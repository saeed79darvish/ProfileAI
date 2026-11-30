const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const b = require('./boardImport');

test('parseCsv handles quoted commas, doubled quotes and CRLF', () => {
  const rows = b.parseCsv('ats,slug,company_name,open_jobs\r\ngreenhouse,acme,"Acme, Inc.",12\r\nashby,beta,"The ""Beta"" Co",3\n');
  assert.deepEqual(rows, [
    { ats: 'greenhouse', slug: 'acme', company_name: 'Acme, Inc.', open_jobs: '12' },
    { ats: 'ashby', slug: 'beta', company_name: 'The "Beta" Co', open_jobs: '3' },
  ]);
});

test('candidatesFromRows keeps systems we can read, cleans slugs, drops duplicates and junk', () => {
  const out = b.candidatesFromRows([
    { ats: 'greenhouse', slug: 'Stripe', company_name: 'Stripe', open_jobs: '500' },
    { ats: 'greenhouse', slug: 'stripe', company_name: 'Stripe', open_jobs: '500' },
    { ats: 'workable', slug: 'acme', company_name: 'Acme', open_jobs: '9' },
    { ats: 'lever', slug: '12345', company_name: '', open_jobs: '2' },
    { ats: 'ashby', slug: 'openai', company_name: '', open_jobs: 'x' },
  ], 'storesignal');
  assert.deepEqual(out, [
    { platform: 'greenhouse', boardToken: 'stripe', name: 'Stripe', source: 'storesignal', sizeHint: 500 },
    { platform: 'ashby', boardToken: 'openai', name: null, source: 'storesignal', sizeHint: 0 },
  ]);
});

const gh = (jobs) => ({ jobs: jobs.map(([title, location]) => ({ title, location: { name: location }, company_name: 'Acme' })) });

test('judgeBoard validates tech companies and ranks by US tech jobs', () => {
  const tech = b.judgeBoard({ platform: 'greenhouse', boardToken: 'acme' }, gh([
    ...Array.from({ length: 20 }, (_, i) => [`Senior Software Engineer ${i}`, 'San Francisco, CA']),
    ['Account Executive', 'New York, NY'], ['Engineer', 'London, UK'],
  ]));
  assert.equal(tech.techUs, 20);
  assert.equal(tech.status, 'validated');
  assert.equal(tech.name, 'Acme');
  assert.equal(tech.ruleVersion, b.RULE_VERSION);
  const small = b.judgeBoard({ platform: 'greenhouse', boardToken: 'tiny' }, gh(Array.from({ length: 11 }, (_, i) => [`Software Engineer ${i}`, 'Denver, CO'])));
  assert.equal(small.status, 'validated');
  assert.ok(tech.score > small.score, `${tech.score} > ${small.score}`);
});

test('judgeBoard rejects non-tech companies, however many jobs they have', () => {
  const retail = b.judgeBoard({ platform: 'greenhouse', boardToken: 'shop' }, gh(Array.from({ length: 150 }, () => ['Store Associate', 'Dallas, TX'])));
  assert.equal(retail.reason, 'not_tech');
  const gym = b.judgeBoard({ platform: 'greenhouse', boardToken: 'gym' }, gh(Array.from({ length: 5000 }, () => ['Personal Trainer', 'Phoenix, AZ'])));
  assert.equal(gym.reason, 'not_tech');
  // The first boards the 2026-11-25 import added: civil-engineering, construction and guard companies whose
  // trades are called engineer, architect and security.
  const civil = b.judgeBoard({ platform: 'greenhouse', boardToken: 'atwellgroup' }, gh([
    ...Array.from({ length: 19 }, () => ['Civil Engineer', 'Denver, CO']),
    ...Array.from({ length: 16 }, () => ['Project Engineer', 'Houston, TX']),
    ['Senior Structural Engineer', 'Detroit, MI'], ['Architect', 'Omaha, NE'], ['Field Engineer Technician', 'Atlanta, GA'],
  ]));
  assert.equal(civil.reason, 'not_tech');
  const guards = b.judgeBoard({ platform: 'greenhouse', boardToken: 'marksman' }, gh(Array.from({ length: 30 }, () => ['Unarmed Security Officer', 'Miami, FL'])));
  assert.equal(guards.reason, 'not_tech');
  // A hardware company with a large software team still counts (Vast: 57 of 201 US roles).
  const space = b.judgeBoard({ platform: 'greenhouse', boardToken: 'vast' }, gh([
    ...Array.from({ length: 45 }, (_, i) => [`Senior Software Engineer ${i}`, 'Long Beach, CA']),
    ...Array.from({ length: 130 }, () => ['Mechanical Engineer II', 'Long Beach, CA']),
  ]));
  assert.equal(space.status, 'validated');
  // A real tech team inside a non-tech company counts (The New York Times: 16 of 113); a token one does not
  // (Carvana: 9 of 1,485).
  const news = b.judgeBoard({ platform: 'greenhouse', boardToken: 'nyt' }, gh([
    ...Array.from({ length: 16 }, (_, i) => [`Senior Software Engineer ${i}`, 'New York, NY']),
    ...Array.from({ length: 97 }, () => ['Senior Video Journalist', 'New York, NY']),
  ]));
  assert.equal(news.status, 'validated');
  const cars = b.judgeBoard({ platform: 'greenhouse', boardToken: 'carvana' }, gh([
    ...Array.from({ length: 9 }, () => ['Systems Administrator', 'Tempe, AZ']),
    ...Array.from({ length: 400 }, () => ['Customer Delivery Driver', 'Phoenix, AZ']),
  ]));
  assert.equal(cars.reason, 'not_tech');
});

test('canReactivate brings back boards the cap or an earlier import rule switched off', () => {
  assert.equal(b.canReactivate({ isActive: false, syncError: 'Removed by board import: not_tech' }), true);
});

test('isSoftwareTitle counts software, data and IT work, not trades named engineer', () => {
  for (const t of ['Senior Software Engineer', 'Data Scientist', 'Machine Learning Researcher', 'Cybersecurity Engineer',
    'Linux Engineer', 'Forward Deployed Engineer', 'Product Manager', 'ServiceNow Developer', 'Robotics Autonomy Engineer',
    'Frontend Engineer', 'Site Reliability Engineer', 'Cloud Platform Engineer', 'Quantitative Researcher', 'Systems Administrator',
    'Engineering Manager', 'Director of Engineering', 'System Engineer']) {
    assert.equal(b.isSoftwareTitle(t), true, t);
  }
  for (const t of ['Civil Engineer', 'Project Engineer', 'Building Engineer I', 'Fire Protection Engineer', 'Architect',
    'Unarmed Security Officer', 'Director of Security', 'Field Engineer', 'Mechanical Engineer', 'Senior Electrical Engineer',
    'Clinical Research Physician', 'Store Associate', 'MEP Coordinator', 'Senior Engineer', 'Network of Care Coordinator']) {
    assert.equal(b.isSoftwareTitle(t), false, t);
  }
});

test('judgeBoard rejects empty, non-US, agency, demo and malformed boards', () => {
  assert.equal(b.judgeBoard({ platform: 'greenhouse', boardToken: 'acme' }, { jobs: [] }).reason, 'empty');
  assert.equal(b.judgeBoard({ platform: 'greenhouse', boardToken: 'acme' }, gh([['Engineer', 'Berlin, Germany']])).reason, 'no_us');
  assert.equal(b.judgeBoard({ platform: 'greenhouse', boardToken: 'acme-staffing' }, gh([['Engineer', 'Austin, TX']])).reason, 'agency');
  assert.equal(b.judgeBoard({ platform: 'ashby', boardToken: 'acme-demo' }, { jobs: [{ title: 'Engineer', location: 'Austin, TX' }] }).reason, 'demo');
  assert.equal(b.judgeBoard({ platform: 'lever', boardToken: 'acme' }, { jobs: [] }).reason, 'not_a_board');
  const lev = [{ text: 'Software Engineer', categories: { location: 'Austin, TX' } }];
  assert.equal(b.judgeBoard({ platform: 'lever', boardToken: 'jobgether' }, lev).reason, 'reposter');
  assert.equal(b.judgeBoard({ platform: 'lever', boardToken: 'aogarciaagency' }, lev).reason, 'reposter');
  const levTeam = Array.from({ length: 6 }, (_, i) => ({ text: `Software Engineer ${i}`, categories: { location: 'Austin, TX' } }));
  assert.equal(b.judgeBoard({ platform: 'lever', boardToken: 'agencyanalytics' }, levTeam).status, 'validated');
});

test('roomToPromote never goes over the cap', () => {
  assert.equal(b.roomToPromote(750, 750, 25), 0);
  assert.equal(b.roomToPromote(760, 750, 25), 0);
  assert.equal(b.roomToPromote(740, 750, 25), 10);
  assert.equal(b.roomToPromote(100, 750, 25), 25);
});

test('canReactivate brings back only boards the cap retired', () => {
  assert.equal(b.canReactivate({ isActive: false, syncError: 'Auto-retired: over active board cap (weakest by job count)' }), true);
  assert.equal(b.canReactivate({ isActive: true, syncError: null }), false);
  assert.equal(b.canReactivate({ isActive: false, syncError: 'Company blocklisted by admin' }), false);
  assert.equal(b.canReactivate({ isActive: false, syncError: 'Request failed with status code 404' }), false);
  assert.equal(b.canReactivate({ isActive: false, syncError: null }), false);
});

test('the bundled StoreSignal file parses into thousands of supported candidates', () => {
  const out = b.candidatesFromRows(b.parseCsv(fs.readFileSync(b.STORESIGNAL_FILE, 'utf8')), 'storesignal');
  assert.ok(out.length > 8000, String(out.length));
  assert.ok(out.every((c) => b.SUPPORTED.has(c.platform)));
});
