#!/usr/bin/env node
/**
 * Builds the company -> website map the job board draws logos from.
 *
 * Production has no Company records linked to jobs, so every logo used to be a
 * guess at "<company>.com". A guess that happens to be a real, different site
 * shows another company's icon ("Clipboard" is not clipboard.com), which is
 * worse than no icon. This script only keeps a domain it can back up:
 *
 *   1. Evidence from the company's own postings: it applies through its own
 *      careers domain (not an ATS host), or its postings link to a site whose
 *      name matches the company.
 *   2. Otherwise a handful of likely domains are fetched, and one is kept only
 *      if the site names the company in its title or site name AND its text
 *      shares vocabulary with the company's job descriptions (so a different
 *      company with the same common word does not pass).
 *
 * A company with nothing verified is left out, and the board shows an initial
 * tile for it instead.
 *
 *   node scripts/buildCompanyDomains.js [outFile] [apiOrigin]
 *
 * Reads the public job API, so it needs no database access. Safe to re-run:
 * the output replaces the old map.
 */
const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;

const OUT = process.argv[2] || path.join(__dirname, '../../frontend/src/pages/CandidateJobs/companyDomains.json');
const API = process.argv[3] || 'https://api.profilleai.com';
// The public API allows 600 requests per 15 minutes per address, so lookups are
// paced and a 429 waits out its Retry-After. Page checks go
// to other sites and run in parallel.
const CONCURRENCY = 6;
// 2s a request is ~450 per 15 minutes, which leaves room under the 600 limit for
// real traffic from the same address. At 450ms this script exhausted the limit
// and locked its own machine out of the site's sign-in.
const MIN_GAP_MS = 2000;
const FETCH_TIMEOUT_MS = 7000;
const UA = 'Mozilla/5.0 (compatible; ProfilleAI-logo-check/1.0)';

// Hosts that say where a posting lives, not who posted it.
const NOT_A_COMPANY = new Set([
  'greenhouse.io', 'lever.co', 'ashbyhq.com', 'workable.com', 'smartrecruiters.com', 'myworkdayjobs.com',
  'workday.com', 'icims.com', 'jobvite.com', 'bamboohr.com', 'recruitee.com', 'breezy.hr', 'teamtailor.com',
  'rippling.com', 'linkedin.com', 'indeed.com', 'google.com', 'adzuna.com', 'remoteok.com', 'weworkremotely.com',
  'theirstack.com', 'wellfound.com', 'notion.site', 'notion.so', 'github.com', 'twitter.com', 'x.com',
  'facebook.com', 'instagram.com', 'youtube.com', 'medium.com', 'glassdoor.com', 'bit.ly', 'forms.gle',
  'careerpuck.com', 'dayforcehcm.com', 'paylocity.com', 'ultipro.com', 'paycomonline.net', 'applytojob.com',
  'eeoc.gov', 'dol.gov', 'ca.gov', 'nyc.gov', 'w3.org', 'adobe.com', 'apple.com', 'microsoft.com', 'amazon.com',
  'wikipedia.org', 'tiktok.com', 'zoom.us', 'calendly.com', 'typeform.com', 'airtable.com', 'docusign.net',
]);
const COMMON_SLDS = new Set(['co', 'com', 'org', 'net', 'gov', 'ac']);

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const stripSuffix = (s) => norm(String(s || '').replace(/\b(inc|llc|ltd|corp|corporation|co|company|technologies|technology|group|holdings)\b\.?/gi, ''));

function registrable(host) {
  const parts = String(host || '').toLowerCase().split(':')[0].split('.').filter(Boolean);
  if (parts.length < 2) return parts.join('.');
  const n = parts.length;
  if (n >= 3 && COMMON_SLDS.has(parts[n - 2]) && parts[n - 1].length === 2) return parts.slice(-3).join('.');
  return parts.slice(-2).join('.');
}
const labelOf = (domain) => norm(domain.split('.')[0]);
const ties = (domain, name) => {
  const label = labelOf(domain);
  return label === name || (name.length >= 4 && (label.includes(name) || (label.length >= 5 && name.includes(label))));
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nextSlot = 0;
async function throttle() {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + MIN_GAP_MS;
  if (slot > now) await sleep(slot - now);
}

async function getJson(url, attempt = 0) {
  await throttle();
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctl.signal });
    if (res.status === 429 && attempt < 4) {
      const wait = (Number(res.headers.get('retry-after')) || 60) * 1000 + 3000;
      console.error(`  rate limited, waiting ${Math.round(wait / 1000)}s`);
      nextSlot = Math.max(nextSlot, Date.now() + wait);
      return getJson(url, attempt + 1);
    }
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

async function fetchPage(domain) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`https://${domain}/`, { headers: { 'User-Agent': UA, Accept: 'text/html' }, redirect: 'follow', signal: ctl.signal });
    if (!res.ok) return null;
    const finalHost = registrable(new URL(res.url).host);
    const html = (await res.text()).slice(0, 150000);
    const pick = (re) => (html.match(re) || [])[1] || '';
    const title = pick(/<title[^>]*>([^<]*)<\/title>/i);
    const site = pick(/property=["']og:site_name["'][^>]*content=["']([^"']*)["']/i) || pick(/content=["']([^"']*)["'][^>]*property=["']og:site_name["']/i);
    const desc = pick(/name=["']description["'][^>]*content=["']([^"']*)["']/i) || pick(/property=["']og:description["'][^>]*content=["']([^"']*)["']/i);
    const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ');
    return { finalHost, title, site, desc, text: `${title} ${site} ${desc} ${text}`.slice(0, 20000) };
  } catch { return null; } finally { clearTimeout(t); }
}

const exists = async (domain) => { try { await dns.lookup(domain); return true; } catch { return false; } };

const words = (s) => new Set((String(s || '').toLowerCase().match(/[a-z]{7,}/g) || []));
const STOP = new Set(['company', 'working', 'experience', 'employees', 'opportunity', 'including', 'required', 'responsibilities', 'business', 'customers', 'together', 'practices', 'candidates', 'position', 'qualified', 'applicants', 'employer', 'benefits', 'looking', 'through', 'because', 'between', 'applicant', 'application', 'support', 'strategic', 'environment', 'professional', 'excellent', 'knowledge', 'description', 'individuals', 'ability', 'programs', 'successful']);
function overlap(pageText, jobText) {
  const a = words(pageText); const b = words(jobText); let n = 0;
  for (const w of b) if (!STOP.has(w) && a.has(w)) n += 1;
  return n;
}

function evidence(name, jobs) {
  const found = new Map();
  const add = (domain, source) => { if (!found.has(domain)) found.set(domain, source); };
  for (const j of jobs) {
    try {
      const r = registrable(new URL(j.applyUrl).host);
      if (!NOT_A_COMPANY.has(r) && ties(r, name)) add(r, 'apply');
    } catch { /* no applyUrl */ }
    const text = `${j.description || ''} ${typeof j.requirements === 'string' ? j.requirements : ''}`;
    for (const m of text.matchAll(/(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+[a-z]{2,})/gi)) {
      const r = registrable(m[1]);
      if (!NOT_A_COMPANY.has(r) && labelOf(r).length >= 3 && ties(r, name)) add(r, 'text');
    }
  }
  return found;
}

function guesses(company, jobs) {
  const base = stripSuffix(company);
  const tokens = [...new Set(jobs.map((j) => norm(j.boardToken)).filter(Boolean))];
  const labels = [...new Set([base, norm(company), ...tokens])].filter((l) => l.length >= 3);
  const out = [];
  for (const l of labels) for (const tld of ['com', 'ai', 'io', 'co']) out.push(`${l}.${tld}`);
  for (const l of labels.slice(0, 2)) out.push(`${l}hq.com`, `get${l}.com`, `use${l}.com`, `try${l}.com`);
  return [...new Set(out)].slice(0, 12);
}

async function resolve(company, jobCount) {
  let jobs = [];
  try {
    const q = `${API}/api/external-jobs?limit=8&company=${encodeURIComponent(company)}`;
    const own = (d) => (d.jobs || []).filter((j) => norm(j.company) === norm(company));
    jobs = own(await getJson(q));
    // The default window is 30 days; a company whose postings are older still counts.
    if (!jobs.length) jobs = own(await getJson(`${q}&datePosted=3months`));
  } catch { return { company, status: 'no-jobs' }; }
  if (!jobs.length) return { company, status: 'no-jobs' };

  const name = stripSuffix(company);
  const jobText = jobs.map((j) => `${j.title} ${j.description || ''}`).join(' ').slice(0, 40000);

  const ev = evidence(name, jobs);
  const apply = [...ev].find(([, s]) => s === 'apply');
  if (apply) {
    // A careers-only domain (coupang.jobs) rarely has the brand's icon; the
    // company's main site does, when it can be confirmed.
    if (/\.(jobs|careers|work)$/.test(apply[0])) {
      const main = `${labelOf(apply[0])}.com`;
      const page = await fetchPage(main);
      if (page && norm(`${page.title} ${page.site}`).includes(name)) return { company, status: 'ok', domain: page.finalHost, how: 'applyUrl-main' };
    }
    return { company, status: 'ok', domain: apply[0], how: 'applyUrl' };
  }

  // Description links name a site; confirm it is up and is the company's.
  for (const [domain] of ev) {
    const page = await fetchPage(domain);
    if (!page) { continue; }
    const named = norm(`${page.title} ${page.site}`).includes(name);
    if (named || overlap(page.text, jobText) >= 4) return { company, status: 'ok', domain, how: 'link' };
  }

  // A guess must beat the obvious one. If "<name>.com" exists but could not be
  // confirmed, it is probably another company's, and so is "<name>.io" or
  // "<name>.ai": that is how "Chime" became chime.io and "Via" via.io. Other
  // TLDs are only tried when the .com does not exist at all.
  const taken = new Set();
  // A short name is too often a common word (ICON, Via, Chime): evidence only.
  if (name.length < 6) return { company, status: 'unverified' };
  for (const domain of guesses(company, jobs)) {
    if (ev.has(domain)) continue;
    const label = domain.split('.')[0];
    const sameLabelTld = /^[a-z0-9-]+\.(ai|io|co)$/.test(domain);
    if (sameLabelTld && taken.has(label)) continue;
    const page = await fetchPage(domain);
    if (domain.endsWith('.com') && !page && !domain.startsWith('get') && !domain.startsWith('use') && !domain.startsWith('try') && !domain.endsWith('hq.com') && await exists(domain)) taken.add(label);
    if (!page) continue;
    if (domain.endsWith('.com') && /^[a-z0-9-]+\.com$/.test(domain)) taken.add(label); // reached it: other TLDs of this name are someone else's unless this one verifies
    // The site must still be that domain (not a parked redirect elsewhere).
    if (page.finalHost !== registrable(domain) && !ties(page.finalHost, name)) continue;
    const head = norm(`${page.title} ${page.site}`);
    const named = name.length >= 3 && head.includes(name);
    if (!named) continue;
    const shared = overlap(page.text, jobText);
    const need = name.length >= 8 ? 3 : 6;
    if (shared >= need) return { company, status: 'ok', domain: page.finalHost, how: `verified(${shared})` };
  }
  return { company, status: 'unverified' };
}

(async () => {
  const { companies } = await getJson(`${API}/api/external-jobs/companies?limit=1000`);
  const list = companies.map((c) => ({ company: c.company, jobCount: Number(c.jobCount) })).filter((c) => !process.env.ONLY || process.env.ONLY.split(',').map(norm).includes(norm(c.company))).slice(0, Number(process.env.LIMIT) || undefined);
  // Resume: keep what an earlier run settled, redo only what failed.
  const previous = {};
  try {
    for (const r of JSON.parse(fs.readFileSync(`${OUT}.report.json`, 'utf8'))) {
      const guessed = r.status === 'ok' && String(r.how).startsWith('verified');
      if ((r.status === 'ok' && !guessed) || (r.status === 'unverified' && !process.env.REDO_UNVERIFIED)) previous[norm(r.company)] = r;
    }
  } catch { /* first run */ }
  console.error(`resolving ${list.length} companies (${Object.keys(previous).length} already settled)`);
  const results = new Array(list.length);
  let next = 0; let done = 0;
  async function worker() {
    for (;;) {
      const i = next; next += 1;
      if (i >= list.length) return;
      const done0 = previous[norm(list[i].company)];
      if (done0) results[i] = done0;
      else { try { results[i] = await resolve(list[i].company, list[i].jobCount); } catch (e) { results[i] = { company: list[i].company, status: 'error' }; } }
      done += 1;
      if (done % 50 === 0) console.error(`  ${done}/${list.length}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const map = {};
  const report = { ok: 0, unverified: 0, other: 0, how: {} };
  results.forEach((r) => {
    if (r.status === 'ok') { map[norm(r.company)] = r.domain; report.ok += 1; report.how[r.how.replace(/\(\d+\)/, '')] = (report.how[r.how.replace(/\(\d+\)/, '')] || 0) + 1; }
    else if (r.status === 'unverified') report.unverified += 1; else report.other += 1;
  });
  fs.writeFileSync(OUT, `${JSON.stringify(map, Object.keys(map).sort(), 0).replace(/,"/g, ',\n"')}\n`);
  fs.writeFileSync(`${OUT}.report.json`, JSON.stringify(results.map((r, i) => ({ ...r, jobCount: list[i].jobCount })), null, 1));
  console.error(JSON.stringify(report));
})();
