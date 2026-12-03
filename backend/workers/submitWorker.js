/**
 * Submit worker · consumes applypilot:submit jobs.
 *
 * Can run two ways:
 *   - In-process: `mountSubmitWorker()` is called from server.js and
 *     shares the API server's pg-boss instance. Good for dev.
 *   - Standalone: `npm run worker` boots this file directly so the
 *     worker can scale separately in production.
 *
 * Flow per job:
 *   1. Load the ApplyPilotApplication row + its ExternalJob (for applyUrl)
 *     + the candidate's Profile, User, and TrainingMemory rows.
 *   2. Render and upload the tailored resume PDF.
 *   3. Pick the right ATS adapter based on applyUrl.
 *   4. Run adapter.submit(ctx) → success | needsHuman | fail.
 *   5. Persist status + artifacts back onto the row.
 */
require('dotenv').config();
const { Op } = require('sequelize');

const { getBoss, shutdown, QUEUES } = require('../lib/queue');
const { createNotification } = require('../services/notificationService');
const {
  ApplyPilotApplication,
  ApplyPilotConfig,
  ExternalJob,
  Job,
  Profile,
  User,
  ApplyPilotTrainingMemory,
} = require('../models');
const { selectAdapter } = require('../services/ats');
const { buildAndUpload } = require('../services/resumePdf');
const { syncTailoredProfileFromApplication } = require('../services/applyPilotService');
const { resolveAndBackfillApplyUrl } = require('../services/applyPilotUrlResolver');
const { buildApplicantProfile } = require('../services/ats/applicantProfile');
const { closeAllBrowsers } = require('../services/ats/browser');

// A real send (load form, fill, submit, wait for confirmation) takes
// 1 to 2 minutes. Past this, Chrome is closed and the outcome is unknown.
const SEND_TIMEOUT_MS = 4 * 60 * 1000;
// A row still "submitting" this long after its attempt started was
// interrupted (crash, deploy, timeout) and must not be sent again blindly.
const STUCK_AFTER_MS = 10 * 60 * 1000;

function outcomeUnknownMessage(app) {
  return `We couldn't confirm whether this application reached ${app.company || 'the company'}. `
    + 'Check your email for a confirmation before sending it again.';
}

// Never resend after an interruption: the form may already have been
// submitted, and sending twice looks bad to the employer.
async function markOutcomeUnknown(app, why) {
  app.status = 'needs_attention';
  app.submissionError = outcomeUnknownMessage(app);
  app.submissionReceipt = { ...(app.submissionReceipt || {}), ok: false, outcomeUnknown: true, why: why || 'interrupted', at: new Date().toISOString() };
  await app.save();
  try {
    await createNotification(
      app.userId,
      'agent_update',
      `Check your email: ${app.company || 'employer'}`,
      `We couldn't confirm whether your application for ${app.role || 'the position'} at ${app.company || 'the company'} went through. Check your email for a confirmation, then tell us in ApplyPilot, Sent.`,
      { applicationId: app.id, updateType: 'outcome_unknown' },
    );
  } catch (_) { /* best effort */ }
}

function withSendTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('send_timed_out');
      err.sendTimedOut = true;
      reject(err);
    }, SEND_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Rows left in "submitting" by a crash or restart become "outcome unknown". */
async function recoverStuckSends() {
  const cutoff = new Date(Date.now() - STUCK_AFTER_MS);
  const stuck = await ApplyPilotApplication.findAll({
    where: { status: 'submitting', lastSubmitAttemptAt: { [Op.lt]: cutoff } },
    limit: 50,
  });
  for (const app of stuck) {
    console.warn(`[submitWorker] stuck send appId=${app.id} since ${app.lastSubmitAttemptAt?.toISOString?.()} -> outcome unknown`);
    await markOutcomeUnknown(app, 'stuck');
  }
  return stuck.length;
}

// An approved row waits this long for its queued job before the sweep
// queues it again (covers approvals made while the sender was off, a
// queue that was down, and retries after a failure before the click).
const REQUEUE_AFTER_MS = 2 * 60 * 1000;
// Older approvals are not sent on their own: the job may be stale. The
// user sees them as "Not sent yet" and can press Send it now.
const REQUEUE_MAX_AGE_MS = 48 * 60 * 60 * 1000;

/**
 * Queue every approved application that is not being worked on. Extra
 * jobs for the same row are harmless: the claim below only lets one
 * through, and the rest see status "submitting" or "submitted" and skip.
 */
async function requeueApproved() {
  const { enqueue } = require('../lib/queue');
  const now = Date.now();
  const rows = await ApplyPilotApplication.findAll({
    where: {
      status: 'approved',
      updatedAt: { [Op.lt]: new Date(now - REQUEUE_AFTER_MS), [Op.gt]: new Date(now - REQUEUE_MAX_AGE_MS) },
    },
    attributes: ['id'],
    order: [['updatedAt', 'ASC']],
    limit: 25,
  });
  for (const row of rows) {
    await enqueue(QUEUES.SUBMIT, { appId: row.id }, { singletonKey: `submit:${row.id}`, retryLimit: 0 });
  }
  if (rows.length) console.log(`[submitWorker] queued ${rows.length} approved application(s) waiting to send`);
  return rows.length;
}

/**
 * A failure before the submit click: nothing reached the company, so put
 * it back in "approved" for the sweep to try again, up to MAX_ATTEMPTS.
 */
async function markRetryOrFail(app, err) {
  if ((app.submitAttempts || 0) < MAX_ATTEMPTS) {
    app.status = 'approved';
    app.submissionError = `Trying again: ${String(err?.message || err).slice(0, 300)}`;
    if (Array.isArray(err?.screenshots) && err.screenshots.length) {
      const existing = Array.isArray(app.submissionScreenshotUrls) ? app.submissionScreenshotUrls : [];
      app.submissionScreenshotUrls = [...existing, ...err.screenshots];
    }
    await app.save();
    console.warn(`[submitWorker] appId=${app.id} will retry (attempt ${app.submitAttempts}/${MAX_ATTEMPTS}): ${err?.message}`);
    return;
  }
  await markFailure(app, err);
  try {
    await createNotification(
      app.userId,
      'agent_update',
      `Couldn't send: ${app.company || 'employer'}`,
      `We tried ${MAX_ATTEMPTS} times to send your application for ${app.role || 'the position'} at ${app.company || 'the company'} and it didn't go through. Nothing was sent. You can try again from ApplyPilot, Sent.`,
      { applicationId: app.id, updateType: 'failed' },
    );
  } catch (_) { /* best effort */ }
}

// Tracks the send in progress so a shutdown can wait for it.
let activeSend = null;
let stopping = false;
const {
  getDecryptedCredential,
  getDecryptedCredentialById,
  markCredentialStatus,
} = require('../services/applyPilotCredentialService');

const MAX_ATTEMPTS = 3;
const CREDENTIAL_REQUIRED_PROVIDERS = new Set([
  'workday',
  'taleo',
  'icims',
  'custom',
]);

function normalizeProviderName(name) {
  const raw = String(name || '').toLowerCase();
  if (!raw) return null;
  if (raw.includes('greenhouse')) return 'greenhouse';
  if (raw.includes('lever')) return 'lever';
  if (raw.includes('ashby')) return 'ashby';
  if (raw.includes('workable')) return 'workable';
  if (raw.includes('smartrecruiters')) return 'smartrecruiters';
  if (raw.includes('workday')) return 'workday';
  if (raw.includes('amazon')) return 'amazon';
  if (raw.includes('taleo')) return 'taleo';
  if (raw.includes('icims')) return 'icims';
  if (raw.includes('custom')) return 'custom';
  return raw;
}

function isCredentialError(err) {
  const text = String(err?.message || '').toLowerCase();
  return (
    text.includes('unauthorized')
    || text.includes('invalid api key')
    || text.includes('invalid credential')
    || text.includes('forbidden')
    || text.includes('authentication')
    || text.includes('login failed')
  );
}

async function loadApplicationContext(appId) {
  const app = await ApplyPilotApplication.findByPk(appId);
  if (!app) throw new Error(`[submitWorker] application ${appId} not found`);

  // Resolve applyUrl — harvested jobs have it directly, internal Job
  // rows currently don't (so those can't be auto-submitted in Phase 1).
  const applyUrl = await resolveAndBackfillApplyUrl(app, { ExternalJob, Job });
  if (app.changed()) await app.save();

  const [user, profile, memory, pilotConfig] = await Promise.all([
    User.findByPk(app.userId, { attributes: ['id', 'firstName', 'lastName', 'email'] }),
    Profile.findOne({ where: { userId: app.userId } }),
    // Newest first: the AI prompt only takes the first 20.
    ApplyPilotTrainingMemory.findAll({ where: { userId: app.userId }, order: [['updatedAt', 'DESC']] }),
    ApplyPilotConfig.findOne({ where: { userId: app.userId } }),
  ]);

  // Load the underlying job row (ExternalJob for harvested postings,
  // internal Job otherwise) so adapters can hand the JD + requirements
  // to the field-mapping LLM. Without this, custom long-form questions
  // ("describe a project where you applied X") have no JD context and
  // tend to be skipped.
  let jobRow = null;
  try {
    if (app.externalJobId) jobRow = await ExternalJob.findByPk(app.externalJobId);
    else if (app.jobId) jobRow = await Job.findByPk(app.jobId);
  } catch (err) {
    console.warn('[submitWorker] job load failed (non-blocking):', err.message);
  }

  const demographics = pilotConfig?.demographics || {};

  // Profile + the ApplyPilot answers from Setup, so phone, salary,
  // notice period and links are answered instead of pausing the send.
  return { app, applyUrl, user, profile: buildApplicantProfile(profile, pilotConfig), memory, demographics, job: jobRow };
}

async function markFailure(app, err, { needsHuman = false } = {}) {
  app.status = needsHuman ? 'needs_attention' : 'failed';
  app.submissionError = String(err?.message || err).slice(0, 2000);
  // Always replace the receipt so questions from an earlier attempt don't
  // come back after they were answered.
  app.submissionReceipt = {
    ok: false,
    needsHuman,
    blockers: Array.isArray(err?.blockers) ? err.blockers : [],
    formRefused: !!err?.formRefused,
    at: new Date().toISOString(),
  };
  // If the adapter attached screenshots to the error (Puppeteer path),
  // persist them so the Review tab can show what the page looked like
  // when submission blew up / paused.
  if (Array.isArray(err?.screenshots) && err.screenshots.length) {
    const existing = Array.isArray(app.submissionScreenshotUrls) ? app.submissionScreenshotUrls : [];
    app.submissionScreenshotUrls = [...existing, ...err.screenshots];
  }
  await app.save();
}

async function runJob(job) {
  const appId = job.data?.appId;
  if (!appId) {
    console.warn('[submitWorker] job with no appId — ignoring');
    return;
  }

  console.log(`[submitWorker] picking up appId=${appId} (attempt ${job.retryCount ?? 0})`);

  let ctx;
  try {
    ctx = await loadApplicationContext(appId);
  } catch (err) {
    console.error('[submitWorker] load failed:', err.message);
    return; // row missing — nothing to mark
  }

  const { app, applyUrl, user, profile, memory, demographics, job: jobRow } = ctx;

  // A row already "submitting" means an earlier attempt was interrupted
  // (crash, restart, timeout) and this is pg-boss retrying it. The form
  // may already have been submitted, so never send it again.
  if (app.status === 'submitting') {
    console.warn(`[submitWorker] appId=${appId} was interrupted mid-send; not resending`);
    await markOutcomeUnknown(app, 'interrupted');
    return;
  }

  // Ignore if state changed since enqueue (e.g. user rejected after approve).
  if (!['approved'].includes(app.status)) {
    console.log(`[submitWorker] skipping appId=${appId}, status=${app.status}`);
    return;
  }

  // Claim this app atomically so a concurrent reject/reopen doesn't get
  // overwritten by a stale instance save.
  const now = new Date();
  const [updatedCount] = await ApplyPilotApplication.update(
    {
      status: 'submitting',
      submitAttempts: (app.submitAttempts || 0) + 1,
      lastSubmitAttemptAt: now,
    },
    {
      where: {
        id: app.id,
        status: 'approved',
      },
    },
  );
  if (!updatedCount) {
    console.log(`[submitWorker] status changed concurrently for appId=${appId}, skipping`);
    return;
  }
  await app.reload();

  // No URL → can't auto-submit, but we still produce the tailored PDF
  // so the candidate can apply manually.
  if (!applyUrl) {
    await markFailure(app, {
      message: 'No applyUrl on the underlying job — candidate must submit manually.',
    }, { needsHuman: true });
    return;
  }

  const adapter = selectAdapter(applyUrl);
  if (!adapter) {
    await markFailure(app, {
      message: `No ATS adapter for ${applyUrl}. Needs Phase 2/3 support.`,
    }, { needsHuman: true });
    app.atsProvider = 'generic-unsupported';
    await app.save();
    return;
  }
  app.atsProvider = adapter.name;
  await app.save();
  console.log(
    `[submitWorker] appId=${appId} adapter=${adapter.name} url=${applyUrl}`,
  );
  const provider = normalizeProviderName(app.atsProvider);
  // Prefer the credential pinned to the application (set when the user
  // explicitly chose an account at approve time). Fall back to a
  // provider-scoped lookup which picks the most-recently-updated active
  // credential and logs a warning if multiple match.
  let credential = null;
  if (provider && CREDENTIAL_REQUIRED_PROVIDERS.has(provider)) {
    if (app.credentialId) {
      credential = await getDecryptedCredentialById({
        userId: app.userId,
        credentialId: app.credentialId,
      });
    }
    if (!credential) {
      credential = await getDecryptedCredential({ userId: app.userId, provider });
    }
  }

  // Some providers generally require an authenticated session or
  // account credentials before auto-submit can proceed.
  if (provider && CREDENTIAL_REQUIRED_PROVIDERS.has(provider) && !credential) {
    const site = provider.charAt(0).toUpperCase() + provider.slice(1);
    await markFailure(app, {
      message: `ApplyPilot can't send applications on ${site} sites yet. Nothing was sent.`,
    }, { needsHuman: true });
    app.submissionReceipt = { ok: false, unsupportedSite: true, provider, at: new Date().toISOString() };
    await app.save();
    return;
  }

  // Render + upload the resume PDF. Buffer is needed for the multipart
  // POST; URL is stored so the UI can show "Resume used".
  let resumePdfBuffer, resumeFileName, submittedPdfUrl;
  try {
    const out = await buildAndUpload(app);
    resumePdfBuffer = out.buffer;
    resumeFileName = out.fileName;
    submittedPdfUrl = out.url;
    if (submittedPdfUrl) {
      app.submittedPdfUrl = submittedPdfUrl;
      await app.save();
    }
  } catch (err) {
    console.error('[submitWorker] resume render failed:', err.message);
    await markRetryOrFail(app, err);
    return;
  }

  // Fire the adapter. Adapters set progress.submitClicked right before
  // the submit click; after that point a failure is never retried.
  const progress = { submitClicked: false };
  try {
    // One-shot verification code (e.g. Greenhouse's 8-char email gate).
    // Stashed by the resolve route. Pass it to the adapter and clear it
    // so it isn't reused by accident on subsequent retries.
    const verificationCode = app.submissionReceipt?.pendingVerificationCode || null;
    if (verificationCode) {
      const cleared = { ...(app.submissionReceipt || {}) };
      delete cleared.pendingVerificationCode;
      delete cleared.pendingVerificationCodeAt;
      app.submissionReceipt = cleared;
      await app.save();
    }

    const receipt = await withSendTimeout(adapter.submit({
      progress,
      app,
      applyUrl,
      profile,
      user,
      memory,
      demographics,
      job: jobRow,
      credential,
      resumePdfBuffer,
      resumeFileName,
      verificationCode,
    }));
    // Cancel-during-submit guard. The user may have hit Reject while
    // the adapter was mid-POST. Re-fetch the row's authoritative status
    // before claiming success — if it's `rejected`, leave the rejection
    // intact but PRESERVE the receipt as evidence: the ATS already
    // accepted the application even though the user changed their mind.
    // We never silently drop proof of submission.
    const fresh = await ApplyPilotApplication.findByPk(appId);
    if (fresh && fresh.status === 'rejected') {
      console.warn(
        `[submitWorker] appId=${appId} rejected mid-submit BUT ATS accepted — preserving receipt as evidence (status stays rejected)`,
      );
      // Stamp the receipt with a clear flag so the UI / downstream code
      // can surface "this was actually sent despite the reject".
      fresh.submissionReceipt = {
        ...(receipt || {}),
        submittedDespiteReject: true,
        submittedAt: new Date().toISOString(),
      };
      fresh.submittedAt = new Date();
      if (Array.isArray(receipt?.screenshots) && receipt.screenshots.length) {
        fresh.submissionScreenshotUrls = receipt.screenshots;
      }
      await fresh.save();

      // Notify the user — they need to know the application went through
      // so they can withdraw it from the employer's side if needed.
      await createNotification(
        app.userId,
        'agent_update',
        `Heads up: ${app.company || 'employer'} application was sent`,
        `Your application for ${app.role || 'the position'} at ${app.company || 'the company'} was already submitted to the employer before you rejected it. You may want to withdraw it directly with the employer.`,
        { applicationId: app.id, updateType: 'submitted_despite_reject' },
      );
      return;
    }
    app.status = 'submitted';
    app.submittedAt = new Date();
    app.submissionReceipt = receipt;
    app.submissionError = null;
    // Persist ordered screenshot timeline when the Puppeteer adapter
    // produced one. API-based adapter returns no screenshots, so this
    // is a no-op for the fast path.
    if (Array.isArray(receipt?.screenshots) && receipt.screenshots.length) {
      app.submissionScreenshotUrls = receipt.screenshots;
    }
    await app.save();

    if (provider && credential) {
      await markCredentialStatus({ userId: app.userId, provider, ok: true });
    }

    // Keep Profile-page provenance accurate (submitted timestamp/status).
    try {
      await syncTailoredProfileFromApplication({
        app,
        profile,
        tailored: app.tailoredResume || {},
        job: null,
      });
    } catch (syncErr) {
      console.warn('[submitWorker] TailoredProfile re-sync failed:', syncErr.message);
    }

    console.log(`[submitWorker] ✓ submitted appId=${appId} via ${adapter.name}`);

    // Notify user of successful submission
    await createNotification(
      app.userId,
      'agent_completed',
      `Application sent to ${app.company || 'employer'}`,
      `Your application for ${app.role || 'the position'} at ${app.company || 'the company'} was submitted successfully.`,
      { applicationId: app.id, updateType: 'submitted' },
    );
  } catch (err) {
    if (err?.sendTimedOut) {
      console.error(`[submitWorker] appId=${appId} send took over ${SEND_TIMEOUT_MS / 1000}s; closing Chrome`);
      await closeAllBrowsers().catch(() => {});
      await app.reload().catch(() => {});
      if (progress.submitClicked) {
        await markOutcomeUnknown(app, 'timed_out');
      } else {
        await markRetryOrFail(app, new Error('The page took too long to load.'));
      }
      return;
    }
    console.warn(`[submitWorker] submit failed appId=${appId}:`, err.message);
    const credentialFailure = isCredentialError(err);
    if (provider && credential && credentialFailure) {
      await markCredentialStatus({ userId: app.userId, provider, ok: false, error: err.message });
    }

    // The employer emailed a one-time code before accepting the form.
    // ApplyPilot can't read the user's email yet, so this one can't be
    // sent automatically. Nothing was sent.
    if (err.verificationEmailRequired || err.useChromeExtension || err.manualReviewRequired) {
      app.status = 'needs_attention';
      app.submissionError = `${app.company || 'This company'} asked for a code sent to your email before accepting the application. ApplyPilot can't read your email yet, so nothing was sent.`;
      app.submissionReceipt = {
        ok: false,
        emailCodeRequired: true,
        reason: 'email_code_gate',
        applyUrl,
        at: new Date().toISOString(),
      };
      if (Array.isArray(err.screenshots) && err.screenshots.length) {
        const existing = Array.isArray(app.submissionScreenshotUrls) ? app.submissionScreenshotUrls : [];
        app.submissionScreenshotUrls = [...existing, ...err.screenshots];
      }
      await app.save();
      try {
        await createNotification(
          app.userId,
          'agent_update',
          `Not sent: ${app.company || 'employer'} asked for an email code`,
          `${app.company || 'The company'} asked for a code sent to your email before accepting your application for ${app.role || 'the position'}. Nothing was sent. See ApplyPilot, Sent.`,
          { applicationId: app.id, updateType: 'email_code_required', applyUrl },
        );
      } catch (_) { /* best effort */ }
      return;
    }

    // After the click, anything other than a clear refusal by the form
    // means we can't tell whether it reached the company. Never resend.
    if (err.outcomeUnknown || (progress.submitClicked && !err.formRefused)) {
      if (Array.isArray(err.screenshots) && err.screenshots.length) {
        const existing = Array.isArray(app.submissionScreenshotUrls) ? app.submissionScreenshotUrls : [];
        app.submissionScreenshotUrls = [...existing, ...err.screenshots];
      }
      await markOutcomeUnknown(app, err.outcomeUnknown ? 'no_confirmation' : 'error_after_submit');
      return;
    }

    if (err.needsHuman || credentialFailure) {
      await markFailure(app, err, { needsHuman: true });
      if (!err.unsupportedAts) {
        try {
          await createNotification(
            app.userId,
            'agent_update',
            `Action needed: ${app.company || 'employer'}`,
            `Your application for ${app.role || 'the position'} at ${app.company || 'the company'} needs your answer before it can be sent.`,
            { applicationId: app.id, updateType: 'needs_attention' },
          );
        } catch (_) { /* best effort */ }
      }
      return;
    }

    // A plain error before the click: nothing was sent, so try again.
    await markRetryOrFail(app, err);
  }
}

async function handleJob(job) {
  if (stopping) return; // shutting down: leave it approved for the next sweep
  // A send is a user's application, not background work: tag its AI calls so
  // the background AI cap (services/aiMeter.js) never blocks one.
  const p = require('../services/aiMeter').runWithContext({ feature: 'applypilot_send' }, () => runJob(job));
  activeSend = p;
  try {
    await p;
  } finally {
    if (activeSend === p) activeSend = null;
  }
}

/**
 * Stop taking new sends and wait (up to maxMs) for the current one to
 * finish, so a deploy doesn't cut a form off mid-submit.
 */
async function drainSender(maxMs = 270_000) {
  stopping = true;
  if (!activeSend) return true;
  console.log('[submitWorker] waiting for the current send to finish before shutting down');
  const done = await Promise.race([
    activeSend.then(() => true, () => true),
    new Promise((r) => setTimeout(() => r(false), maxMs)),
  ]);
  return done;
}

/**
 * Mount the worker onto the shared pg-boss instance. Call from server.js.
 * Returns an unsubscribe function for graceful shutdown.
 */
async function mountSubmitWorker() {
  const boss = await getBoss();
  // Ensure the queue exists (pg-boss v10 requires explicit creation).
  if (typeof boss.createQueue === 'function') {
    try { await boss.createQueue(QUEUES.SUBMIT); } catch (_) { /* already exists */ }
  }
  const workerId = await boss.work(
    QUEUES.SUBMIT,
    // One job per fetch, one Chrome at a time: each send needs a few
    // hundred MB. Retries are handled by markRetryOrFail + the sweep.
    { batchSize: 1 },
    async (jobOrJobs) => {
      // pg-boss v10 passes an array; v9 passes a single job. Handle both.
      const jobs = Array.isArray(jobOrJobs) ? jobOrJobs : [jobOrJobs];
      for (const j of jobs) {
        try {
          await handleJob(j);
        } catch (err) {
          // Unexpected (e.g. database down). The row stays approved or is
          // swept later; nothing is resent blindly.
          console.error('[submitWorker] job crashed:', err?.message || err);
        }
      }
    }
  );
  console.log(`[submitWorker] mounted on ${QUEUES.SUBMIT} (workerId=${workerId})`);
  return async () => boss.offWork(workerId);
}

// ---- Standalone entrypoint: `node workers/submitWorker.js` -----
if (require.main === module) {
  (async () => {
    // Connect Sequelize so models are usable. In dev server.js already
    // ran sync({ alter: true }); when running the worker standalone we
    // just authenticate — no schema changes from here.
    const { sequelize } = require('../models');
    await sequelize.authenticate();
    console.log('[submitWorker] standalone · DB connected');
    // Respect the switch even here, so a leftover standalone service
    // can't become a second sender next to the cron worker's.
    if (!require('../config/featureFlags').applyPilotAutoSubmit) {
      console.log('[submitWorker] APPLYPILOT_AUTOSUBMIT is not true; staying idle');
    } else {
      await startSender();
    }

    const stop = async () => {
      console.log('[submitWorker] shutting down…');
      await shutdown();
      await sequelize.close();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  })().catch((err) => {
    console.error('[submitWorker] fatal boot error:', err);
    process.exit(1);
  });
}

/**
 * Start the sender in a background process (the cron worker in
 * production, or `npm run worker` on its own): recover interrupted sends,
 * keep sweeping for stuck ones, then take approved applications off the
 * queue one at a time. Never call this from the API web service.
 */
async function startSender() {
  await recoverStuckSends().catch((err) => console.warn('[submitWorker] stuck-send sweep failed:', err.message));
  const unmount = await mountSubmitWorker();
  const sweep = async () => {
    if (stopping) return;
    await recoverStuckSends().catch((err) => console.warn('[submitWorker] stuck-send sweep failed:', err.message));
    await requeueApproved().catch((err) => console.warn('[submitWorker] approved sweep failed:', err.message));
  };
  await sweep();
  setInterval(sweep, 2 * 60 * 1000).unref();
  return unmount;
}

module.exports = {
  mountSubmitWorker, handleJob, recoverStuckSends, requeueApproved, startSender, drainSender, MAX_ATTEMPTS,
};
