/* utils/feedScope: kept here because the test glob only covers services/. */
const test = require('node:test');
const assert = require('node:assert/strict');

const { isUsPlace, isEnglishTitle, isDefaultFeedQuery, visitorCountry, defaultFeedScope } = require('../utils/feedScope');

test('US places are read from state codes, names, bare cities and remote-only', () => {
  for (const place of [
    'San Francisco', 'Austin, TX', 'Los Angeles, CA', 'Louisiana', 'Remote', 'Remote (United States)', 'U.S. Remote',
    'US - Remote', 'Remote, USA', 'New York, New York, United States', 'Seattle, WA; Remote', 'Atlanta, USA',
    'California (Remote)', 'Remote: United States', 'El Segundo, CA', 'Americas (USA or Canada)',
  ]) assert.equal(isUsPlace(place), true, place);
});

test('places elsewhere stay out of a US default feed', () => {
  for (const place of [
    'London', 'London, UK', 'Remote (Canada)', 'Toronto, Ontario, Canada', 'Curitiba', 'Sao Paulo', 'Mexico City',
    'Bengaluru', 'Seoul, South Korea', 'Remote - India', 'Remote Brazil', 'Hybrid', 'Berlin, Germany', 'Singapore',
    'Dublin, Ireland', 'Vancouver, BC',
  ]) assert.equal(isUsPlace(place), false, place);
});

test('"or" between provinces is not Oregon', () => {
  assert.equal(isUsPlace('Canada - Remote (ON, AB, BC, or NS Only)'), false);
  assert.equal(isUsPlace('Portland, OR'), true);
});

test('a posting that names a US city among others is US-eligible', () => {
  assert.equal(isUsPlace('Denver, CO - Hybrid; Toronto, Ontario - Remote'), true);
});

test('an empty location is unknown, not foreign', () => {
  assert.equal(isUsPlace(''), true);
  assert.equal(isUsPlace(null), true);
});

test('titles in other languages are dropped, English ones kept', () => {
  for (const t of [
    'Analista de Implementação de Mídia Paga', 'Executivo(a) de Novos Negócios – Logística',
    'Ingeniero de datos', 'Gerente de Ventas', 'Softwareentwickler für Backend', 'ソフトウェアエンジニア',
  ]) assert.equal(isEnglishTitle(t), false, t);
  for (const t of [
    'Senior Frontend Engineer', 'Sr. Engineer – Platform', 'Assistant Designer, Accessories', 'Head of Sales, Las Vegas',
    'Product Manager (Growth) · Remote', 'Associate Project Manager, Permitting [Arizona]',
  ]) assert.equal(isEnglishTitle(t), true, t);
});

test('only the unfiltered feed gets the default scope', () => {
  assert.notEqual(defaultFeedScope({}, 'US'), null);
  assert.notEqual(defaultFeedScope({ page: '2', limit: '20', sort: 'recommended' }, 'US'), null);
  for (const f of ['search', 'location', 'locationType', 'company', 'datePosted', 'experienceLevel', 'startup', 'roleHint']) {
    assert.equal(defaultFeedScope({ [f]: 'x' }, 'US'), null, f);
  }
});

test('the language rule applies everywhere; the country rule only to a US visitor', () => {
  const jobs = [
    { title: 'Senior Frontend Engineer', location: 'Austin, TX' },
    { title: 'Analista de Implementa\u00E7\u00E3o', location: 'Curitiba' },
    { title: 'Staff Engineer', location: 'London, UK' },
    { title: 'Product Manager', location: 'Remote' },
  ];
  const titles = (country) => jobs.filter(defaultFeedScope({}, country).keep).map((j) => j.title);
  assert.deepEqual(titles('US'), ['Senior Frontend Engineer', 'Product Manager']);
  assert.deepEqual(titles('DE'), ['Senior Frontend Engineer', 'Staff Engineer', 'Product Manager']);
  assert.deepEqual(titles(''), ['Senior Frontend Engineer', 'Staff Engineer', 'Product Manager']);
  assert.equal(defaultFeedScope({}, 'US').scope.country, 'US');
  assert.equal(defaultFeedScope({}, 'DE').scope, null);
});

test('a visitor can ask for every country and keeps the language rule', () => {
  const all = defaultFeedScope({ scope: 'all' }, 'US');
  assert.equal(all.scope, null);
  assert.equal(all.keep({ title: 'Staff Engineer', location: 'London, UK' }), true);
  assert.equal(all.keep({ title: 'Analista de Dados', location: 'Curitiba' }), false);
  assert.notEqual(defaultFeedScope({ scope: 'all' }, 'US'), null);
});

test('the visitor country is only taken from a two-letter header', () => {
  const req = (v) => ({ get: (h) => (h === 'x-visitor-country' ? v : undefined) });
  assert.equal(visitorCountry(req('us')), 'US');
  assert.equal(visitorCountry(req('USA')), '');
  assert.equal(visitorCountry(req("US'; DROP")), '');
  assert.equal(visitorCountry(req(undefined)), '');
  assert.equal(visitorCountry({}), '');
});
