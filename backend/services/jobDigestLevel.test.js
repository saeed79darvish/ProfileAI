const test = require('node:test');
const assert = require('node:assert/strict');

const { makeDigestLevelMismatch } = require('./jobDigestService');

const intern = { title: 'Software Engineering Intern' };
const entry = { title: 'Software Engineer', experienceLevel: 'entry' };

test('without stated preferences the digest keeps its inferred rule', () => {
  assert.equal(makeDigestLevelMismatch({ inferredLevel: 'mid' })(intern), true);
  assert.equal(makeDigestLevelMismatch({ inferredLevel: 'mid' })(entry), false);
  assert.equal(makeDigestLevelMismatch({ inferredLevel: 'senior' })(entry), true);
  assert.equal(makeDigestLevelMismatch({ inferredLevel: 'entry' })(intern), false);
});

test('a stated student stage keeps internships when the profile reads one rung up', () => {
  const mismatch = makeDigestLevelMismatch({ constraints: { careerStage: 'new_grad' }, inferredLevel: 'entry' });
  assert.equal(mismatch(intern), false);
  assert.equal(mismatch(entry), false);
});

// resolveCandidateLevel (6dcbfe5): a clearly senior profile outweighs a stale
// student-stage answer, so the digest drops internships for that person.
test('a clearly senior profile outweighs a stale student stage', () => {
  const mismatch = makeDigestLevelMismatch({ constraints: { careerStage: 'new_grad' }, inferredLevel: 'senior' });
  assert.equal(mismatch(intern), true);
  assert.equal(mismatch(entry), true);
});

test('a stated senior level drops entry roles even when inference says mid', () => {
  const mismatch = makeDigestLevelMismatch({ constraints: { seniority: 'senior' }, inferredLevel: 'mid' });
  assert.equal(mismatch(entry), true);
  assert.equal(mismatch(intern), true);
});
