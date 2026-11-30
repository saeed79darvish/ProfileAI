'use strict';

/**
 * Ashby HQ Puppeteer ATS adapter.
 *
 * Handles application forms hosted on:
 *   https://jobs.ashbyhq.com/<company>/<jobId>/application
 *   https://app.ashbyhq.com/posting/<company>/<jobId>
 *
 * Ashby forms are React-rendered and use data-testid/aria attributes for
 * inputs. We wait for the React shell to hydrate before harvesting fields.
 */

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { mapFormFields }    = require('./mapFields');
const { uploadScreenshot } = require('../screenshotUpload');

// ──────────────────────────────────────────────────────────────────────────────
// Lazy Puppeteer loader
// ──────────────────────────────────────────────────────────────────────────────

const {
  launchBrowser, hasVisibleCaptcha, readPostSubmit, outcomeUnknownError, formRefusedError, markSubmitClicked, hasCaptchaChallenge, humanCheckError,
} = require('./browser');

// ──────────────────────────────────────────────────────────────────────────────
// URL matching
// ──────────────────────────────────────────────────────────────────────────────

const ASHBY_RE = /https?:\/\/(?:jobs|app)\.ashbyhq\.com\//i;

function parseUrl(url) {
  if (!url) return null;
  const raw = String(url);
  return ASHBY_RE.test(raw) ? { kind: 'ashby' } : null;
}

function matches(url) {
  return !!parseUrl(url);
}

// Job links point at the posting (jobs.ashbyhq.com/<co>/<id>); the form
// lives on its /application tab, so go straight there.
function toApplyFormUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length >= 2 && parts[2] !== 'application') {
      u.pathname = `/${parts[0]}/${parts[1]}/application`;
    }
    return u.toString();
  } catch (_) {
    return url;
  }
}

// Ashby renders the application as a plain <div> container, not a
// <form>, so every query is scoped to whichever of these exists.
const FORM_ROOT = 'form, .ashby-application-form-container';

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────

async function captureStep(page, { userId, appId, step, label }) {
  let url = null;
  try {
    const buffer = await page.screenshot({ type: 'png', fullPage: true });
    url = await uploadScreenshot(buffer, { userId, appId, step, label });
  } catch (err) {
    console.warn(`[ashbyPuppeteer] screenshot step=${step} failed: ${err.message}`);
  }
  return { url, label, capturedAt: new Date().toISOString() };
}

/** Detect captcha / login walls before we try to fill anything. */
async function detectHumanBlockers(page) {
  const blockers = [];

  if (await hasVisibleCaptcha(page)) {
    blockers.push({
      field: { label: 'Captcha challenge', rawName: 'captcha' },
      reason: 'captcha_required',
    });
  }

  return blockers;
}

/**
 * Harvest form fields from a React-rendered Ashby apply page.
 *
 * Ashby renders inputs as standard <input>/<textarea>/<select> elements but
 * wraps them in `[data-testid*="field"]` or `[class*="ashby"]` containers
 * with associated `<label>` siblings.
 */
async function harvestFieldsFromDom(page) {
  return page.evaluate((rootSel) => {
    const root = document.querySelector(rootSel) || document;
    const nodes = Array.from(root.querySelectorAll(
      'input:not([type="hidden"]), textarea, select',
    )).filter((el) => !/recaptcha/i.test(el.name || el.id || ''));
    const fields = [];
    const seen   = new Set();

    const resolveLabel = (el) => {
      // 1. Explicit <label for="id">
      if (el.id) {
        const lb = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lb) return lb.textContent.trim();
      }
      // 2. Implicit wrapping <label>
      const implicit = el.closest('label');
      if (implicit) {
        const clone = implicit.cloneNode(true);
        clone.querySelectorAll('input,textarea,select,button').forEach((n) => n.remove());
        const txt = clone.textContent.trim();
        if (txt) return txt;
      }
      // 3. aria-label / aria-labelledby
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel) return ariaLabel.trim();
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const lb = document.getElementById(labelledBy);
        if (lb) return lb.textContent.trim();
      }
      // 4. Closest container with a label/heading child
      const container = el.closest(
        '[data-testid*="field"], [data-testid*="question"], [class*="Field"], [class*="Question"]',
      ) || el.parentElement;
      if (container) {
        const candidate = container.querySelector('label, [class*="label"], [class*="Label"]');
        if (candidate && !candidate.contains(el)) {
          return candidate.textContent.trim();
        }
      }
      return el.placeholder || el.name || el.id || '';
    };

    // Ashby marks required questions with an asterisk or a "required"
    // class on the label instead of the input's required attribute.
    const markedRequired = (el) => {
      const container = el.closest('[class*="Field" i], [class*="Question" i], [data-testid*="field"], fieldset');
      if (!container) return false;
      const lb = container.querySelector('label, legend');
      return /\*\s*$/.test((lb && lb.textContent || '').trim()) || !!container.querySelector('label [class*="required" i], [class*="required" i] > label');
    };

    for (const el of nodes) {
      const type = (el.type || '').toLowerCase();
      const key  = el.name || el.id;
      if (!key || seen.has(key)) continue;
      seen.add(key);

      const isSelect   = el.tagName === 'SELECT';
      const isTextarea = el.tagName === 'TEXTAREA';
      const opts = isSelect
        ? Array.from(el.options || []).map((o) => ({
            label: (o.textContent || '').trim(),
            value: o.value,
          }))
        : undefined;

      fields.push({
        name:     key,
        rawName:  key,
        label:    resolveLabel(el),
        description: el.placeholder || '',
        type: type || (isTextarea ? 'textarea' : (isSelect ? 'select' : 'text')),
        required: !!el.required || el.getAttribute('aria-required') === 'true' || markedRequired(el),
        options:  opts,
      });
    }

    // Yes/No questions are two buttons, not inputs. Give each a synthetic
    // name so it can be mapped, filled by clicking, and checked as required.
    const groups = Array.from(root.querySelectorAll('div, fieldset')).filter((g) => {
      const btns = Array.from(g.children).filter((c) => c.tagName === 'BUTTON');
      if (btns.length !== 2) return false;
      const t = btns.map((b) => (b.textContent || '').trim().toLowerCase()).sort().join('|');
      return t === 'no|yes';
    });
    groups.forEach((g, i) => {
      const container = g.closest('[class*="Field" i], [class*="Question" i], [data-testid*="field"], fieldset') || g.parentElement;
      const lb = container && container.querySelector('label, legend, [class*="label" i]');
      const label = ((lb && !lb.contains(g) ? lb.textContent : '') || '').trim();
      if (!label) return;
      const key = `yesno:${i}`;
      g.setAttribute('data-ap-yesno', key);
      fields.push({
        name: key, rawName: key, label, description: '', type: 'yesno',
        required: /\*\s*$/.test(label) || !!(container && container.querySelector('[class*="required" i]')),
        options: [{ label: 'Yes', value: 'Yes' }, { label: 'No', value: 'No' }],
      });
    });

    return fields;
  }, FORM_ROOT);
}

async function fillField(page, name, value, fieldMeta) {
  if (value == null || value === '') return false;

  if (String(name).startsWith('yesno:')) {
    const want = /^(y|yes|true)$/i.test(String(value).trim()) ? 'yes' : 'no';
    return !!(await page.evaluate((key, w) => {
      const g = document.querySelector(`[data-ap-yesno="${key}"]`);
      const btn = g && Array.from(g.children).find((b) => (b.textContent || '').trim().toLowerCase() === w);
      if (!btn) return false;
      btn.click();
      return true;
    }, name, want));
  }

  const safeName = String(name)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');

  const handle =
    (await page.$(`[name="${safeName}"]`)) ||
    (await page.$(`#${safeName}`));
  if (!handle) return false;

  const metaType = String(fieldMeta?.type || '').toLowerCase();
  const tag      = await page.evaluate((el) => el.tagName.toLowerCase(), handle);
  const type     = await page.evaluate((el) => (el.type || '').toLowerCase(), handle);

  if (metaType === 'select' || tag === 'select') {
    const target = String(value).toLowerCase().trim();
    return !!(await page.evaluate((el, t) => {
      const hit = Array.from(el.options || []).find((o) => {
        const lbl = (o.textContent || '').trim().toLowerCase();
        const val = String(o.value || '').trim().toLowerCase();
        return lbl === t || val === t || (lbl && lbl.includes(t));
      });
      if (!hit) return false;
      el.value = hit.value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, handle, target));
  }

  if (type === 'checkbox') {
    const v = String(value).toLowerCase().trim();
    const shouldCheck = ['yes', 'true', '1', 'on', 'checked'].includes(v);
    await page.evaluate((el, check) => {
      if (el.checked !== check) el.click();
    }, handle, shouldCheck);
    return true;
  }

  if (type === 'radio') {
    const target = String(value).toLowerCase().trim();
    return !!(await page.evaluate((el, t) => {
      const radios = document.querySelectorAll(`input[type="radio"][name="${el.name}"]`);
      for (const r of radios) {
        const val = String(r.value || '').toLowerCase().trim();
        const lbl = (r.labels && r.labels[0]) ? r.labels[0].textContent.trim().toLowerCase() : '';
        if (val === t || lbl === t || (lbl && lbl.includes(t))) {
          r.click();
          return true;
        }
      }
      return false;
    }, handle, target));
  }

  await handle.click({ clickCount: 3 });
  await handle.type(String(value), { delay: 12 });
  return true;
}

/** Locate the primary submit / "Apply" button. */
async function findSubmitElement(page) {
  const selectors = [
    // Ashby-specific test ids
    'button[data-testid="submit-application-button"]',
    'button[data-testid*="submit"]',
    // Generic form fallbacks
    'form button[type="submit"]',
    'form input[type="submit"]',
    'button[class*="submit" i]',
    'button[class*="apply" i]',
  ];
  for (const sel of selectors) {
    const el = await page.$(sel);
    if (el) return el;
  }

  // Text-based fallback
  const buttons = await page.$$('button');
  for (const btn of buttons) {
    const text = await page.evaluate((el) => (el?.textContent || '').trim().toLowerCase(), btn);
    if (!text) continue;
    if (
      text === 'submit application' ||
      text === 'submit' ||
      text === 'apply' ||
      text === 'apply now' ||
      text.includes('submit application') ||
      text.includes('apply now')
    ) {
      return btn;
    }
  }

  return null;
}

/** Check whether the post-submit page looks like a Ashby confirmation. */
async function isConfirmationPage(page, text) {
  const url = page.url();
  if (/\/confirmation|\/thank-you|\/submitted|\/success/i.test(url)) return true;

  // Visible text only: scripts and hidden markup can mention success on
  // the form page itself.
  if (
    /your application (has been|was) (submitted|received)|application submitted|thank you for applying|thanks for (your application|applying)|we[''`]?ve received your application/i.test(text)
  ) return true;

  // A success component only counts once the application form is gone.
  return page.evaluate(() => {
    if (document.querySelector('.ashby-application-form-container form, #_systemfield_resume')) return false;
    const el = document.querySelector('[data-testid*="confirmation"], [data-testid*="success"], [class*="Confirmation"], [class*="SuccessPage"]');
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }).catch(() => false);
}

// ──────────────────────────────────────────────────────────────────────────────
// Main submit function
// ──────────────────────────────────────────────────────────────────────────────

async function submit(ctx) {
  const { app } = ctx;
  const dryRun   = !!ctx.dryRun;
  const applyUrl = ctx.applyUrl || app?.applicationUrl || app?.jobUrl;

  if (!parseUrl(applyUrl)) {
    throw new Error('Ashby adapter received a non-Ashby URL');
  }

  // Write resume PDF to a temp file for Puppeteer's uploadFile API
  const tmpDir     = fs.mkdtempSync(path.join(os.tmpdir(), 'applypilot-ashby-'));
  const resumeFile = path.join(tmpDir, ctx.resumeFileName || 'resume.pdf');
  fs.writeFileSync(resumeFile, ctx.resumePdfBuffer);

  const { browser, newPage } = await launchBrowser();
  const page = await newPage();

  const screenshots = [];
  const resolutions = [];

  try {
    // ── 1. Load the apply page ─────────────────────────────────────────────
    // Not networkidle2: Ashby keeps analytics requests open, so it can
    // time out on a page that is ready. The selector wait below is the gate.
    await page.goto(toApplyFormUrl(applyUrl), { waitUntil: 'domcontentloaded', timeout: 60_000 });

    // Ashby React forms need a moment to hydrate
    await page.waitForSelector(
      '.ashby-application-form-container input, form input',
      { timeout: 30_000 },
    );

    screenshots.push(await captureStep(page, {
      userId: app.userId,
      appId:  app.id,
      step:   '01-loaded',
      label:  'Ashby form loaded',
    }));

    // ── 2. Blocker check ──────────────────────────────────────────────────
    const blockers = await detectHumanBlockers(page);
    if (blockers.length) {
      const err = new Error('Ashby form requires manual interaction before auto-submit can continue.');
      err.needsHuman = true;
      err.blockers   = blockers;
      throw err;
    }

    // ── 3. Harvest & map form fields ──────────────────────────────────────
    const fields   = await harvestFieldsFromDom(page);
    const mappable = fields.filter((f) => f.type !== 'file');
    const mapped   = await mapFormFields({
      app:          ctx.app,
      fields:       mappable,
      profile:      ctx.profile,
      user:         ctx.user,
      memory:       ctx.memory,
      demographics: ctx.demographics,
      job:          ctx.job,
    });

    if (Array.isArray(mapped.resolutions) && mapped.resolutions.length) {
      resolutions.push(...mapped.resolutions);
    }

    if (mapped.blockers?.length) {
      const count = mapped.blockers.length;
      const err   = new Error(
        `Ashby form needs ${count} required field${count === 1 ? '' : 's'} not fully mapped.`,
      );
      err.needsHuman = true;
      err.blockers   = mapped.blockers;
      throw err;
    }

    // ── 4. Fill fields ────────────────────────────────────────────────────
    const fieldByName = new Map(fields.map((f) => [f.name || f.id, f]));
    for (const [name, value] of Object.entries(mapped.values || {})) {
      try {
        await fillField(page, name, value, fieldByName.get(name) || null);
      } catch (e) {
        console.warn(`[ashbyPuppeteer] fill failed for ${name}: ${e.message}`);
      }
    }

    // ── 5. Upload resume ──────────────────────────────────────────────────
    // #_systemfield_resume is Ashby's real resume field. The first file
    // input on the page is usually "Autofill from resume", which only
    // re-parses the PDF into the fields we already filled, so skip it.
    const fileInput =
      (await page.$('input[type="file"]#_systemfield_resume')) ||
      (await page.$('input[type="file"][name*="resume" i]')) ||
      (await page.$('input[type="file"][aria-label*="resume" i]')) ||
      (await page.evaluateHandle(() => Array.from(document.querySelectorAll('input[type="file"]')).find((el) => {
        let n = el; for (let i = 0; i < 5 && n; i++) n = n.parentElement;
        return !/autofill/i.test(n?.innerText || '');
      }) || null).then((h) => h.asElement()));
    if (fileInput) {
      await fileInput.uploadFile(resumeFile);
      await new Promise((r) => setTimeout(r, 900));
    }

    screenshots.push(await captureStep(page, {
      userId: app.userId,
      appId:  app.id,
      step:   '02-filled',
      label:  'Form filled',
    }));

    // ── 6. Dry-run exit ───────────────────────────────────────────────────
    if (dryRun) {
      screenshots.push(await captureStep(page, {
        userId: app.userId,
        appId:  app.id,
        step:   '03-preview',
        label:  'Pre-submit preview',
      }));

      return {
        ok:              true,
        dryRun:          true,
        provider:        'ashby',
        confirmationUrl: null,
        previewUrl:      page.url(),
        submittedAt:     null,
        screenshots:     screenshots.filter((s) => s.url),
        resolutions,
      };
    }

    // ── 7. Required check: catch blanks before the click, by name ───────
    const unanswered = fields.filter((f) => f.required && f.type !== 'file'
      && !Object.prototype.hasOwnProperty.call(mapped.values || {}, f.name));
    if (unanswered.length) {
      const err = new Error(`Ashby form has ${unanswered.length} required question${unanswered.length === 1 ? '' : 's'} we couldn't answer.`);
      err.needsHuman = true;
      err.blockers = unanswered.map((f) => ({ field: f, label: f.label, name: f.name, reason: 'required_unanswered' }));
      throw err;
    }

    // ── 8. Submit ─────────────────────────────────────────────────────────
    const submitEl = await findSubmitElement(page);
    if (!submitEl) {
      const err = new Error('Could not locate Ashby submit button.');
      err.needsHuman = true;
      err.blockers   = [{
        field:  { label: 'Submit button', rawName: 'submit_button' },
        reason: 'manual_submit_required',
      }];
      throw err;
    }

    const navP = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => null);
    await submitEl.evaluate((n) => n.scrollIntoView({ block: 'center' })).catch(() => {});
    try {
      await submitEl.click();
    } catch (_) {
      const ok = await submitEl.evaluate((n) => { if (n.disabled) return false; n.click(); return true; }).catch(() => false);
      if (!ok) throw new Error("Ashby's submit button couldn't be pressed. Nothing was sent.");
    }
    markSubmitClicked(ctx);
    await navP;

    // Give the React confirmation component time to render
    await new Promise((r) => setTimeout(r, 3_000));

    const after = await readPostSubmit(page);
    const confirmed = await isConfirmationPage(page, after.text);

    screenshots.push(await captureStep(page, {
      userId: app.userId,
      appId:  app.id,
      step:   '03-confirmation',
      label:  confirmed ? 'Confirmation' : 'Post-submit page',
    }));

    if (!confirmed) {
      const err = (await hasCaptchaChallenge(page)) ? humanCheckError('Ashby')
        : after.errors.length ? formRefusedError('Ashby', after.errors) : outcomeUnknownError('Ashby', page.url());
      throw err;
    }

    return {
      ok:              true,
      provider:        'ashby',
      confirmationUrl: page.url(),
      submittedAt:     new Date().toISOString(),
      screenshots:     screenshots.filter((s) => s.url),
      resolutions,
    };
  } catch (err) {
    try {
      screenshots.push(await captureStep(page, {
        userId: app.userId,
        appId:  app.id,
        step:   'error',
        label:  `Error: ${String(err.message || 'unknown').slice(0, 80)}`,
      }));
    } catch (_) {
      // best effort
    }
    err.screenshots = screenshots.filter((s) => s.url);
    err.resolutions = Array.isArray(err.resolutions) ? err.resolutions : resolutions;
    throw err;
  } finally {
    try { await browser.close(); } catch (_) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

module.exports = {
  name: 'ashby',
  matches,
  submit,
  parseUrl,
};
