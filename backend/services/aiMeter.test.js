const test = require('node:test');
const assert = require('node:assert/strict');
// Stand in for the AIApiCalls table, so recording a call opens no database.
const tablePath = require.resolve('../models/AIApiCall');
require.cache[tablePath] = { id: tablePath, filename: tablePath, loaded: true, exports: { create: async () => null } };
const meter = require('./aiMeter');

// Pretend the tally was just read, so no database is touched.
function spentToday(dollars) {
  Object.assign(meter._budget, {
    day: new Date().toISOString().slice(0, 10), dbSpent: dollars, localSpent: 0, checkedAt: Date.now(), warnedDay: 'x',
  });
}

test('background AI stops once today\'s background spend reaches the cap', async () => {
  delete process.env.BACKGROUND_AI_DAILY_CAP_USD; // default $5
  spentToday(4.99);
  await meter.checkBackgroundBudget({});
  spentToday(5);
  await assert.rejects(meter.checkBackgroundBudget({}), { code: 'BACKGROUND_AI_BUDGET' });
});

test('work for a user, a feature or a request is never capped', async () => {
  spentToday(500);
  await meter.checkBackgroundBudget({ userId: 'u1' });
  await meter.checkBackgroundBudget({ feature: 'applypilot_send' });
  await meter.checkBackgroundBudget({ route: 'GET /api/external-jobs/' });
});

test('the cap is a setting, and 0 turns it off', async () => {
  spentToday(12);
  process.env.BACKGROUND_AI_DAILY_CAP_USD = '20';
  await meter.checkBackgroundBudget({});
  process.env.BACKGROUND_AI_DAILY_CAP_USD = '0';
  await meter.checkBackgroundBudget({});
  delete process.env.BACKGROUND_AI_DAILY_CAP_USD;
});

test('a wrapped background call is refused before it reaches the provider', async () => {
  spentToday(6);
  let called = false;
  const client = meter.meterAnthropic({ messages: { create: async () => { called = true; return {}; } } });
  await assert.rejects(client.messages.create({ model: 'claude-haiku-4-5' }), { code: 'BACKGROUND_AI_BUDGET' });
  assert.equal(called, false);
  // The same call for a user goes through.
  await meter.runWithContext({ userId: 'u1' }, () => client.messages.create({ model: 'claude-haiku-4-5' }));
  assert.equal(called, true);
});
