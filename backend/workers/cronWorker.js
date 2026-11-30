/**
 * Cron worker — dedicated process for scheduled jobs.
 *
 * In production this should run as a SEPARATE process (e.g. via
 * `npm run cron`) so it doesn't compete with the API server for CPU /
 * memory and so multi-instance API deploys don't duplicate scheduled
 * work (every instance would otherwise fire the same cron).
 *
 * For local/dev convenience the API process can still embed these cron
 * tasks by setting RUN_CRON_INLINE=true (see server.js).
 */
require('dotenv').config();

const cron = require('node-cron');

function startCron({ inline = false } = {}) {
  const tag = inline ? '[Cron:inline]' : '[Cron:worker]';
  const enableExternalJobsCron =
    process.env.ENABLE_EXTERNAL_JOBS_CRON === 'true'
    || process.env.NODE_ENV === 'production';
  // On in production unless explicitly switched off with
  // ENABLE_APPLYPILOT_SCOUT_CRON=false (the ApplyPilot off switch).
  const enableApplyPilotScoutCron =
    process.env.ENABLE_APPLYPILOT_SCOUT_CRON === 'true'
    || (process.env.NODE_ENV === 'production' && process.env.ENABLE_APPLYPILOT_SCOUT_CRON !== 'false');
  const enableJobDigestCron =
    process.env.ENABLE_JOB_DIGEST_CRON === 'true'
    || process.env.NODE_ENV === 'production';
  const enableProfileReminderCron =
    process.env.ENABLE_PROFILE_REMINDER_CRON === 'true'
    || process.env.NODE_ENV === 'production';

  if (!enableExternalJobsCron && !enableApplyPilotScoutCron && !enableJobDigestCron && !enableProfileReminderCron) {
    console.warn(`${tag} ⚠️  No cron tasks enabled. Set ENABLE_EXTERNAL_JOBS_CRON=true, ENABLE_APPLYPILOT_SCOUT_CRON=true, ENABLE_JOB_DIGEST_CRON=true, or ENABLE_PROFILE_REMINDER_CRON=true.`);
    return;
  }

  if (enableExternalJobsCron) {
    const { syncAllBoards } = require('../services/externalJobService');
    cron.schedule('*/15 * * * *', () => {
      console.log(`${tag} Running external jobs sync...`);
      syncAllBoards().catch(err => console.error(`${tag} External jobs sync error:`, err.message));
    });
    // Initial run after a short delay so the DB pool warms up first.
    setTimeout(() => {
      syncAllBoards().catch(err => console.error(`${tag} Initial external jobs sync error:`, err.message));
    }, 10000);
    console.log(`${tag} ✓ External jobs sync scheduled (every 15min)`);

    // Weekly startup-board discovery: crawl the YC directory for new
    // Greenhouse/Lever/Ashby boards and upsert them (idempotent). Runs Sunday
    // 04:00 server time by default. The boot bootstrap seeds the initial set;
    // this keeps it growing as new YC companies appear. Uncapped sweep, but
    // weekly cadence keeps the outbound crawl cost low.
    const discoverySchedule = process.env.STARTUP_DISCOVERY_CRON || '0 4 * * 0';
    cron.schedule(discoverySchedule, () => {
      console.log(`${tag} Running startup-board discovery...`);
      const { discoverYcBoards, discoverGetroBoards } = require('../services/startupBoardDiscovery');
      // Getro VC-portfolio networks (cheap, high-yield) then the YC directory.
      discoverGetroBoards({ startId: 1, endId: 1500 })
        .then(r => console.log(`${tag} Getro discovery: +${r.created} boards (gh=${r.counts.greenhouse}, lever=${r.counts.lever}, ashby=${r.counts.ashby}) from ${r.networks} networks.`))
        .catch(err => console.error(`${tag} Getro discovery error:`, err.message))
        .finally(() => {
          discoverYcBoards({ concurrency: 5 })
            .then(r => console.log(`${tag} YC discovery: +${r.created} boards (gh=${r.counts.greenhouse}, lever=${r.counts.lever}, ashby=${r.counts.ashby}) from ${r.probed} sites.`))
            .catch(err => console.error(`${tag} YC discovery error:`, err.message));
        });
    });
    console.log(`${tag} ✓ Startup-board discovery scheduled (${discoverySchedule})`);

    // Board import (services/boardImport.js): the StoreSignal directory of
    // ~9k Greenhouse/Ashby/Lever boards waits in BoardCandidates. Each tick
    // checks a few against their public feeds (one request a second) and
    // promotes the best into ATSBoards only while there is room under
    // MAX_ACTIVE_BOARDS, so raising that one env var is how the corpus grows.
    // Disable with ENABLE_BOARD_IMPORT=false.
    if (process.env.ENABLE_BOARD_IMPORT !== 'false') {
      const { runBoardImportTick } = require('../services/boardImport');
      let importRunning = false;
      const importTick = () => {
        if (importRunning) return;
        importRunning = true;
        runBoardImportTick()
          .then(({ seeded, checked, promoted }) => {
            if (seeded.inserted || checked.checked || promoted.added) {
              console.log(`${tag} Board import: +${seeded.inserted} candidates, checked ${checked.checked} (${checked.validated} ok, ${checked.rejected} rejected${checked.removed ? `, ${checked.removed} live boards removed` : ''}${checked.rateLimited ? ', rate limited' : ''}), added ${promoted.added} boards (${promoted.active}/${promoted.cap} active)`);
            }
          })
          .catch((err) => console.error(`${tag} Board import error:`, err.message))
          .finally(() => { importRunning = false; });
      };
      const importEvery = process.env.BOARD_IMPORT_CRON || '*/10 * * * *';
      cron.schedule(importEvery, importTick, { recoverMissedExecutions: false });
      setTimeout(importTick, 60000);
      console.log(`${tag} ✓ Board import scheduled (${importEvery})`);
    }
  } else {
    console.log(`${tag} External jobs sync disabled`);
  }

  if (enableApplyPilotScoutCron) {
    const { runScout } = require('../services/applyPilotScout');
    cron.schedule('*/10 * * * *', () => {
      console.log(`${tag} Running ApplyPilot scout...`);
      runScout().catch(err => console.error(`${tag} ApplyPilot scout error:`, err.message));
    });
    console.log(`${tag} ✓ ApplyPilot scout scheduled (every 10min)`);
  } else {
    console.log(`${tag} ApplyPilot scout disabled`);
  }

  if (enableJobDigestCron) {
    const { runDailyJobDigest } = require('../services/jobDigestService');
    // Daily at 08:00 (server timezone). Override with JOB_DIGEST_CRON if needed.
    const schedule = process.env.JOB_DIGEST_CRON || '0 8 * * *';
    cron.schedule(schedule, () => {
      console.log(`${tag} Running daily job-match digest...`);
      runDailyJobDigest().catch(err => console.error(`${tag} Job digest error:`, err.message));
    }, { recoverMissedExecutions: false });
    console.log(`${tag} ✓ Daily job-match digest scheduled (${schedule})`);
  } else {
    console.log(`${tag} Daily job-match digest disabled`);
  }

  if (enableProfileReminderCron) {
    const { runProfileReminders } = require('../services/profileReminderService');
    // Hourly, so each signup hears from us about a day later rather than at
    // whatever fixed hour a daily run lands on. Once per user, ever.
    cron.schedule('5 * * * *', () => {
      runProfileReminders().catch(err => console.error(`${tag} Profile reminder error:`, err.message));
    }, { recoverMissedExecutions: false });
    console.log(`${tag} ✓ Profile reminder email scheduled (hourly)`);
  } else {
    console.log(`${tag} Profile reminder email disabled`);
  }
}

module.exports = { startCron };

// Entry point when run directly (`node workers/cronWorker.js` / `npm run cron`).
// Also starts the interval-based corpus-hygiene sweeps (ghost scan, embed/skill
// backfill, prune, compaction, dedupe, board cap) — see sweepWorker.js. They
// used to run inline on the API web dyno regardless of RUN_CRON_INLINE, where
// they collided with each other and with request traffic for DB locks and
// heap, producing deadlocks and "JavaScript heap out of memory" crashes.
// Bundled into this same standalone process so one dedicated worker instance
// covers both, instead of paying for a second Render service.
if (require.main === module) {
  console.log('[Cron:worker] Starting standalone cron worker...');
  startCron({ inline: false });

  const { startSweeps } = require('./sweepWorker');
  startSweeps();

  // ApplyPilot sender (Chrome fills and submits approved applications).
  // It lives here, not in the API: inside the 512MB API a single send ran
  // out of memory and took production down (2026-11-23). This worker has
  // its own memory, and the sender runs one application at a time.
  if (require('../config/featureFlags').applyPilotAutoSubmit) {
    require('./submitWorker').startSender()
      .then(() => console.log('[Cron:worker] \u2713 ApplyPilot sender running'))
      .catch((err) => console.error('[Cron:worker] ApplyPilot sender failed to start:', err?.message || err));
  } else {
    console.log('[Cron:worker] ApplyPilot sender off (APPLYPILOT_AUTOSUBMIT is not true)');
  }

  // On a deploy, let an application that is mid-send finish first (Render
  // waits up to maxShutdownDelaySeconds, set in render.yaml), so a push
  // never cuts a form off after its submit click.
  let shuttingDown = false;
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Cron:worker] Received ${sig}, exiting.`);
    try {
      const { drainSender } = require('./submitWorker');
      const finished = await drainSender(270_000);
      if (!finished) console.warn('[Cron:worker] send still running at shutdown; the sweep will mark it outcome unknown');
    } catch (_) { /* sender never loaded */ }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
