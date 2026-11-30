const test = require('node:test');
const assert = require('node:assert');
const { parseMappings } = require('./mapFields');

test('reads a clean reply', () => {
  const r = parseMappings('{"mappings":[{"fieldName":"a","answer":"Yes","confidence":90}]}');
  assert.strictEqual(r.mappings.length, 1);
});

test('reads a reply with raw line breaks inside a long answer', () => {
  const raw = '```json\n{"mappings":[{"fieldName":"why","answer":"I like the product.\nI have shipped React apps.","confidence":80},{"fieldName":"h1b","answer":"No","confidence":95}]}\n```';
  const r = parseMappings(raw);
  assert.strictEqual(r.mappings.length, 2);
  assert.match(r.mappings[0].answer, /shipped React/);
});

test('keeps the readable mappings when one is broken', () => {
  const raw = '{"mappings":[{"fieldName":"a","answer":"ok","confidence":90},{"fieldName":"b","answer":"bad "quote" here","confidence":50}]}';
  const r = parseMappings(raw);
  assert.ok(r.mappings.some((m) => m.fieldName === 'a'));
});

test('returns no mappings for garbage', () => {
  assert.strictEqual(parseMappings('sorry, I cannot').mappings.length, 0);
});

const { fillIdentityFields } = require('./mapFields');
test('a "Full name" field gets the full name, not the last name', () => {
  const ctx = { user: { firstName: 'Saeed', lastName: 'Darvish' }, profile: {} };
  const r = fillIdentityFields([{ name: 'name', label: 'Full name✱', type: 'text' }], ctx);
  assert.strictEqual(r.mapped.name, 'Saeed Darvish');
  const r2 = fillIdentityFields([{ name: 'q1', label: 'Full Name', type: 'text' }], ctx);
  assert.strictEqual(r2.mapped.q1, 'Saeed Darvish');
  const r3 = fillIdentityFields([{ name: 'last_name', label: 'Last name', type: 'text' }], ctx);
  assert.strictEqual(r3.mapped.last_name, 'Darvish');
});
