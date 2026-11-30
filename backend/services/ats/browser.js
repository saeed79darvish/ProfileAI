/**
 * Shared browser launcher for the Puppeteer ATS adapters.
 *
 * Every adapter used to hardcode its own user agent (Chrome 120 or 124
 * on an old macOS) while the bundled browser is a newer Chromium, so
 * the UA string, navigator.userAgentData and the real engine disagreed.
 * We now take the browser's own UA and only drop the "Headless" marker,
 * so everything a site can read reports the same version.
 */
let puppeteerLib = null;

function getPuppeteer() {
  if (puppeteerLib) return puppeteerLib;
  try {
    const extra = require('puppeteer-extra');
    const StealthPlugin = require('puppeteer-extra-plugin-stealth');
    extra.use(StealthPlugin());
    puppeteerLib = extra;
  } catch (_) {
    try {
      puppeteerLib = require('puppeteer');
    } catch (err) {
      throw new Error('puppeteer is not installed. Run `npm install puppeteer puppeteer-extra puppeteer-extra-plugin-stealth` in /backend.');
    }
  }
  return puppeteerLib;
}

// Every browser an adapter opens, so a send that runs past its time
// limit can be closed from outside (adapters only close their own
// browser when they finish or throw).
const activeBrowsers = new Set();

async function closeAllBrowsers() {
  const list = [...activeBrowsers];
  activeBrowsers.clear();
  await Promise.allSettled(list.map((b) => b.close()));
  return list.length;
}

async function launchBrowser({ userDataDir, extraArgs = [], viewport = { width: 1280, height: 900 } } = {}) {
  const browser = await getPuppeteer().launch({
    headless: 'new',
    userDataDir: userDataDir || undefined,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      `--window-size=${viewport.width},${viewport.height}`,
      ...extraArgs,
    ],
  });
  activeBrowsers.add(browser);
  browser.once('disconnected', () => activeBrowsers.delete(browser));
  const ua = (await browser.userAgent()).replace(/HeadlessChrome/g, 'Chrome');
  const newPage = async () => {
    const page = await browser.newPage();
    await page.setViewport(viewport);
    await page.setUserAgent(ua);
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    return page;
  };
  return { browser, newPage, userAgent: ua };
}

/**
 * True only when the page shows a CAPTCHA a person has to solve.
 *
 * Many ATS pages (Ashby, Lever) embed an invisible reCAPTCHA that scores
 * the session in the background and never asks the user anything. Its
 * iframe and [data-sitekey] are always present, so matching on those
 * alone flagged every application as needing a human. We only count a
 * visible checkbox/challenge widget.
 */
async function hasVisibleCaptcha(page) {
  return page.evaluate(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 30 && r.height > 30 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
    };
    const frames = Array.from(document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"]'));
    if (frames.some((f) => !/size=invisible/i.test(f.src) && !/\/bframe/i.test(f.src) && visible(f))) return true;
    const widgets = Array.from(document.querySelectorAll('div.g-recaptcha, div.h-captcha, div.cf-turnstile'));
    return widgets.some((w) => (w.getAttribute('data-size') || '').toLowerCase() !== 'invisible' && visible(w));
  }).catch(() => false);
}

/**
 * After the submit click: is a picture/puzzle challenge on screen (the
 * reCAPTCHA "bframe" or hCaptcha challenge frame)? The submission waits
 * behind it, so nothing was sent. ApplyPilot never solves these.
 */
async function hasCaptchaChallenge(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('iframe')).some((f) => {
    const src = f.src || '';
    if (!/recaptcha\/.*bframe|hcaptcha.*challenge|challenges\.cloudflare/i.test(src)) return false;
    const r = f.getBoundingClientRect();
    const st = getComputedStyle(f);
    return r.width > 100 && r.height > 100 && st.visibility !== 'hidden' && st.opacity !== '0';
  })).catch(() => false);
}

function humanCheckError(provider) {
  const err = new Error(`${provider} asked to prove a human is applying (a picture test) after submit. ApplyPilot doesn't solve these, so nothing was sent.`);
  err.humanCheck = true;
  err.needsHuman = true;
  err.formRefused = true; // nothing reached the company
  return err;
}

/**
 * What the page shows after the submit click: its visible text (never
 * scripts or hidden markup, which can contain "thank you" on any form) and
 * any visible field errors, which mean the form refused the submission.
 */
async function readPostSubmit(page) {
  return page.evaluate(() => {
    const visible = (n) => {
      const r = n.getBoundingClientRect();
      const s = window.getComputedStyle(n);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const errs = new Set();
    document.querySelectorAll('[role="alert"], .error, .error-message, .field-error, [class*="error" i], [data-testid*="error" i]').forEach((n) => {
      const t = (n.innerText || '').trim();
      if (t && t.length < 200 && visible(n)) errs.add(t);
    });
    return { text: ((document.body && document.body.innerText) || '').slice(0, 8000), errors: Array.from(errs).slice(0, 8) };
  }).catch(() => ({ text: '', errors: [] }));
}

/** The form was submitted but no confirmation was seen: never resend blindly. */
function outcomeUnknownError(provider, url) {
  const err = new Error(`${provider} showed no confirmation after submit. URL: ${url}`);
  err.outcomeUnknown = true;
  return err;
}

/** The ATS refused the form (visible field errors): nothing was sent. */
function formRefusedError(provider, errors) {
  const err = new Error(`${provider} did not accept the form: ${errors.slice(0, 5).join(' | ')}`);
  err.formRefused = true;
  err.needsHuman = true;
  return err;
}

/** Adapters call this right before the submit click. */
function markSubmitClicked(ctx) {
  if (ctx && ctx.progress) ctx.progress.submitClicked = true;
}

module.exports = {
  getPuppeteer, launchBrowser, hasVisibleCaptcha, closeAllBrowsers,
  readPostSubmit, outcomeUnknownError, formRefusedError, markSubmitClicked, hasCaptchaChallenge, humanCheckError,
};
