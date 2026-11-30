const fs = require('fs');
const os = require('os');
const path = require('path');
const { mapFormFields } = require('./mapFields');
const { uploadScreenshot } = require('../screenshotUpload');

const {
  launchBrowser, hasVisibleCaptcha, readPostSubmit, outcomeUnknownError, formRefusedError, markSubmitClicked, hasCaptchaChallenge, humanCheckError,
} = require('./browser');

function parseUrl(url) {
  if (!url) return null;
  const raw = String(url);
  if (/https?:\/\/(?:jobs\.)?lever\.co\//i.test(raw)) {
    return { kind: 'lever' };
  }
  return null;
}

function matches(url) {
  return !!parseUrl(url);
}

// Job links point at the posting (jobs.lever.co/<co>/<id>); the form
// only exists on its /apply sub-page, so go straight there.
function toApplyFormUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length >= 2 && parts[2] !== 'apply') {
      u.pathname = `/${parts[0]}/${parts[1]}/apply`;
    }
    return u.toString();
  } catch (_) {
    return url;
  }
}

async function captureStep(page, { userId, appId, step, label }) {
  let url = null;
  try {
    const buffer = await page.screenshot({ type: 'png', fullPage: true });
    url = await uploadScreenshot(buffer, { userId, appId, step, label });
  } catch (err) {
    console.warn(`[leverPuppeteer] screenshot step=${step} failed: ${err.message}`);
  }
  return { url, label, capturedAt: new Date().toISOString() };
}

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

async function harvestFieldsFromDom(page) {
  return page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('form input, form textarea, form select'))
      .filter((el) => el.type !== 'hidden' && !/captcha/i.test(el.name || el.id || ''));
    const fields = [];
    const seen = new Set();

    const labelFor = (el) => {
      const direct = el.labels && el.labels[0] ? el.labels[0] : null;
      if (direct) return direct.textContent.trim();
      const byFor = el.id ? document.querySelector(`label[for="${el.id}"]`) : null;
      if (byFor) return byFor.textContent.trim();
      const wrapper = el.closest('[class*="field"], [class*="question"], .application-question') || el.parentElement;
      if (!wrapper) return '';
      const candidate = wrapper.querySelector('label, h3, h4, [class*="label"]');
      if (!candidate) return '';
      if (candidate.querySelector('input, textarea, select')) return '';
      return candidate.textContent.trim();
    };

    const clean = (s) => String(s || '').replace(/\s+/g, ' ').replace(/[\s✱*]+$/, '').trim();
    // Radio / checkbox groups: each input's own <label> is just the
    // option ("Yes"), so the question has to come from the enclosing
    // .application-question, and the options from the whole group.
    const questionFor = (el) => {
      // Each option sits in its own <li>, so look for the question
      // container first and only fall back to a fieldset.
      const q = el.closest('.application-question') || el.closest('fieldset');
      const lbl = q && q.querySelector('.application-label, legend');
      return lbl ? lbl.innerText : '';
    };
    const optionLabel = (el) => {
      const l = el.closest('label') || (el.id && document.querySelector(`label[for="${el.id}"]`));
      return clean(l ? l.innerText : el.value);
    };

    for (const el of nodes) {
      const type = (el.type || '').toLowerCase();
      if (type === 'hidden') continue;
      const key = el.name || el.id;
      if (!key) continue;
      if (seen.has(key)) continue;
      seen.add(key);

      const isSelect = el.tagName === 'SELECT';
      const isTextarea = el.tagName === 'TEXTAREA';
      const isGroup = (type === 'radio' || type === 'checkbox') && el.name;
      const group = isGroup ? nodes.filter((n) => n.name === el.name) : null;
      const options = isSelect
        ? Array.from(el.options || []).map((o) => ({ label: (o.textContent || '').trim(), value: o.value }))
        : (group && (type === 'radio' || group.length > 1)
          ? group.map((n) => ({ label: optionLabel(n), value: n.value }))
          : undefined);

      fields.push({
        name: key,
        rawName: key,
        label: clean(isGroup && (type === 'radio' || group.length > 1) ? (questionFor(el) || labelFor(el)) : labelFor(el)),
        description: '',
        type: type || (isTextarea ? 'textarea' : (isSelect ? 'select' : 'text')),
        required: !!el.required || el.getAttribute('aria-required') === 'true',
        options,
      });
    }

    return fields;
  });
}

async function fillField(page, name, value, fieldMeta) {
  if (value == null || value === '') return false;

  const escapedName = String(name)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');

  const handle = await page.$(`[name="${escapedName}"]`) || await page.$(`#${escapedName}`);
  if (!handle) return false;

  const metaType = String(fieldMeta?.type || '').toLowerCase();
  const tag = await page.evaluate((el) => el.tagName.toLowerCase(), handle);
  const type = await page.evaluate((el) => (el.type || '').toLowerCase(), handle);

  if (metaType === 'select' || tag === 'select') {
    const target = String(value).toLowerCase().trim();
    const selected = await page.evaluate((el, t) => {
      const opts = Array.from(el.options || []);
      const hit = opts.find((o) => {
        const lbl = (o.textContent || '').trim().toLowerCase();
        const val = String(o.value || '').trim().toLowerCase();
        return lbl === t || val === t || (lbl && lbl.includes(t));
      });
      if (!hit) return false;
      el.value = hit.value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, handle, target);
    return !!selected;
  }

  if (type === 'checkbox') {
    const v = String(value).toLowerCase().trim();
    const shouldCheck = ['yes', 'true', '1', 'on', 'checked'].includes(v);
    await page.evaluate((el, check) => {
      if (el.checked !== check) {
        el.click();
      }
    }, handle, shouldCheck);
    return true;
  }

  if (type === 'radio') {
    const target = String(value).toLowerCase().trim();
    const clicked = await page.evaluate((el, t) => {
      const name = el.name;
      if (!name) return false;
      const radios = document.querySelectorAll(`input[type="radio"][name="${name}"]`);
      for (const r of radios) {
        const val = String(r.value || '').toLowerCase().trim();
        const lblEl = r.labels && r.labels[0] ? r.labels[0] : null;
        const lbl = lblEl ? lblEl.textContent.trim().toLowerCase() : '';
        if (val === t || lbl === t || (lbl && lbl.includes(t))) {
          r.click();
          return true;
        }
      }
      return false;
    }, handle, target);
    return !!clicked;
  }

  await handle.click({ clickCount: 3 });
  await handle.type(String(value), { delay: 12 });
  return true;
}

/** Wait (up to 40s) until Lever has finished uploading and reading the resume. */
async function waitForResumeReady(page) {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const busy = await page.evaluate(() => /uploading|parsing resume|analyzing|processing/i.test(
      Array.from(document.querySelectorAll('.resume-upload-label, .application-question, .upload-file-overlay, form'))
        .slice(0, 3).map((n) => n.innerText || '').join(' '),
    )).catch(() => false);
    if (!busy) return;
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

/**
 * Click submit. A click Chrome refuses ("not clickable") never reached the
 * form, so it is retried with a DOM click; only a click that went through
 * marks the send as past the point of no return.
 */
async function clickSubmit(page, el, ctx, provider) {
  await el.evaluate((n) => n.scrollIntoView({ block: 'center' })).catch(() => {});
  await new Promise((r) => setTimeout(r, 400));
  try {
    await el.click();
  } catch (_) {
    const ok = await el.evaluate((n) => { if (n.disabled) return false; n.click(); return true; }).catch(() => false);
    if (!ok) {
      const err = new Error(`${provider}'s submit button couldn't be pressed. Nothing was sent.`);
      throw err;
    }
  }
  markSubmitClicked(ctx);
}

async function findSubmitElement(page) {
  const selectors = [
    'form button[type="submit"]',
    'form input[type="submit"]',
    'button[data-qa="btn-submit-application"]',
    'button[class*="submit"]',
  ];
  for (const selector of selectors) {
    const el = await page.$(selector);
    if (el) return el;
  }

  const handles = await page.$$('button');
  for (const handle of handles) {
    const text = await page.evaluate((el) => (el?.textContent || '').trim().toLowerCase(), handle);
    if (!text) continue;
    if (text.includes('submit application') || text.includes('apply') || text === 'submit') {
      return handle;
    }
  }
  return null;
}

async function submit(ctx) {
  const { app } = ctx;
  const dryRun = !!ctx.dryRun;
  const applyUrl = ctx.applyUrl || app?.applicationUrl || app?.jobUrl;

  if (!parseUrl(applyUrl)) {
    throw new Error('Lever adapter received a non-Lever URL');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'applypilot-lever-'));
  const resumeFile = path.join(tmpDir, ctx.resumeFileName || 'resume.pdf');
  fs.writeFileSync(resumeFile, ctx.resumePdfBuffer);

  const { browser, newPage } = await launchBrowser();
  const page = await newPage();

  const screenshots = [];
  const resolutions = [];

  try {
    await page.goto(toApplyFormUrl(applyUrl), { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForSelector('form', { timeout: 20_000 });

    screenshots.push(await captureStep(page, {
      userId: app.userId,
      appId: app.id,
      step: '01-loaded',
      label: 'Lever form loaded',
    }));

    const blockers = await detectHumanBlockers(page);
    if (blockers.length) {
      const err = new Error('Lever requires manual interaction before auto-submit can continue.');
      err.needsHuman = true;
      err.blockers = blockers;
      throw err;
    }

    const fields = await harvestFieldsFromDom(page);
    const mappable = fields.filter((f) => f.type !== 'file');
    const mapped = await mapFormFields({
      app: ctx.app,
      fields: mappable,
      profile: ctx.profile,
      user: ctx.user,
      memory: ctx.memory,
      demographics: ctx.demographics,
      job: ctx.job,
    });

    if (Array.isArray(mapped.resolutions) && mapped.resolutions.length) {
      resolutions.push(...mapped.resolutions);
    }

    if (mapped.blockers?.length) {
      const err = new Error(
        `Lever needs ${mapped.blockers.length} required field${mapped.blockers.length === 1 ? '' : 's'} not fully mapped.`,
      );
      err.needsHuman = true;
      err.blockers = mapped.blockers;
      throw err;
    }

    // Resume first: Lever parses it and autofills the form, so uploading
    // after our answers would overwrite them, and submit stays blocked
    // while it is still "Parsing resume".
    const fileInput = await page.$('form input[type="file"][name*="resume" i]')
      || await page.$('form input[type="file"]');
    if (fileInput) {
      await fileInput.uploadFile(resumeFile);
      await waitForResumeReady(page);
    }

    const fieldByName = new Map(fields.map((f) => [f.name || f.id, f]));
    for (const [name, value] of Object.entries(mapped.values || {})) {
      try {
        await fillField(page, name, value, fieldByName.get(name) || null);
      } catch (e) {
        console.warn(`[leverPuppeteer] fill failed for ${name}: ${e.message}`);
      }
    }

    screenshots.push(await captureStep(page, {
      userId: app.userId,
      appId: app.id,
      step: '02-filled',
      label: 'Form filled',
    }));

    if (dryRun) {
      screenshots.push(await captureStep(page, {
        userId: app.userId,
        appId: app.id,
        step: '03-preview',
        label: 'Pre-submit preview',
      }));

      return {
        ok: true,
        dryRun: true,
        provider: 'lever',
        confirmationUrl: null,
        previewUrl: page.url(),
        submittedAt: null,
        screenshots: screenshots.filter((s) => s.url),
        resolutions,
      };
    }

    const submitEl = await findSubmitElement(page);
    if (!submitEl) {
      const err = new Error('Could not locate Lever submit button.');
      err.needsHuman = true;
      err.blockers = [{
        field: { label: 'Submit button', rawName: 'submit_button' },
        reason: 'manual_submit_required',
      }];
      throw err;
    }

    await waitForResumeReady(page);
    const navP = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => null);
    await clickSubmit(page, submitEl, ctx, 'Lever');
    await navP;
    await new Promise((r) => setTimeout(r, 2_000));

    const url = page.url();
    const after = await readPostSubmit(page);
    const success = /application submitted|thanks for applying|thank you for (applying|your application)|we have received your application/i.test(after.text)
      || /\/thanks|thank-you|submitted|confirmation/i.test(url);

    screenshots.push(await captureStep(page, {
      userId: app.userId,
      appId: app.id,
      step: '03-confirmation',
      label: success ? 'Confirmation' : 'Post-submit page',
    }));

    if (!success) {
      const err = (await hasCaptchaChallenge(page)) ? humanCheckError('Lever')
        : after.errors.length ? formRefusedError('Lever', after.errors) : outcomeUnknownError('Lever', url);
      err.screenshots = screenshots.filter((s) => s.url);
      throw err;
    }

    return {
      ok: true,
      provider: 'lever',
      confirmationUrl: url,
      submittedAt: new Date().toISOString(),
      screenshots: screenshots.filter((s) => s.url),
      resolutions,
    };
  } catch (err) {
    try {
      screenshots.push(await captureStep(page, {
        userId: app.userId,
        appId: app.id,
        step: 'error',
        label: `Error: ${String(err.message || 'unknown').slice(0, 80)}`,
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
  name: 'lever',
  matches,
  submit,
  parseUrl,
};
