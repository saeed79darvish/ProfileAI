/**
 * What the job board shows before anyone has told it what they want.
 *
 * A visitor with no profile, no search and no filters used to get the whole
 * corpus newest-first: a Portuguese posting in Curitiba, a Seoul role, thirteen
 * near-identical rows from one employer. For someone in the United States that
 * is a feed with nothing to start from. The default feed is therefore narrowed
 * in two ways, and ONLY there:
 *
 *   language  postings whose title is plainly not English
 *   country   for a US visitor, postings placed in the US (or plain "Remote")
 *
 * Any search or filter turns both off, and `scope=all` lets a visitor widen the
 * country rule themselves. The response says when the country scope was applied
 * so the page can show it, with that way out.
 *
 * The rules run in code over the newest few thousand postings, not as SQL
 * regexes: measured, the same conditions in SQL cost ~450ms a page on a corpus
 * a quarter the size of production's, because the planner has to test every
 * row. In code it is a loop over ids, titles and locations, cached for the
 * minutes the feed is stable.
 *
 * Country is judged from free text, so the rule is precision-first: a place we
 * cannot read is left out of the default feed (it is still one tap away, with
 * "Show all countries" or a Location filter). State codes count only in upper case, since "or" in "Remote (ON, AB or
 * NS only)" is not Oregon.
 */

const STATE_NAMES = [
  'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut', 'delaware', 'florida',
  'hawaii', 'idaho', 'illinois', 'indiana', 'iowa', 'kansas', 'kentucky', 'louisiana', 'maine', 'maryland',
  'massachusetts', 'michigan', 'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada',
  'new hampshire', 'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio', 'oklahoma',
  'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota', 'tennessee', 'texas', 'utah',
  'vermont', 'virginia', 'washington', 'west virginia', 'wisconsin', 'wyoming', 'district of columbia',
];
const STATE_CODES = [
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME',
  'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA',
  'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
];
// Cities that postings give without a state. Names shared with a well-known city
// elsewhere (Cambridge, Manchester, Richmond, Newark...) are left out: they
// carry a state when they mean the US one.
const CITIES = [
  'san francisco', 'new york', 'nyc', 'los angeles', 'seattle', 'austin', 'boston', 'chicago', 'denver', 'atlanta',
  'miami', 'dallas', 'houston', 'san diego', 'san jose', 'san mateo', 'palo alto', 'mountain view', 'sunnyvale',
  'menlo park', 'redwood city', 'santa clara', 'cupertino', 'oakland', 'brooklyn', 'irvine', 'boulder', 'portland',
  'philadelphia', 'phoenix', 'minneapolis', 'detroit', 'pittsburgh', 'salt lake city', 'nashville', 'raleigh',
  'charlotte', 'las vegas', 'sacramento', 'santa monica', 'culver city', 'el segundo', 'long beach', 'pasadena',
  'bellevue', 'redmond', 'washington dc', 'reston', 'mclean', 'tampa', 'orlando', 'indianapolis', 'kansas city',
  'st louis', 'st. louis', 'baltimore', 'ann arbor', 'milwaukee', 'cleveland', 'cincinnati', 'omaha', 'tucson',
  'albuquerque', 'honolulu', 'south san francisco', 'fremont', 'santa barbara', 'hoboken', 'jersey city',
  'stamford', 'boise', 'plano', 'scottsdale', 'tempe', 'burbank', 'hawthorne', 'torrance', 'fort worth',
  'san antonio', 'oklahoma city', 'louisville', 'memphis', 'new orleans',
];

const word = (alternatives) => `(^|[^a-z])(${alternatives.map((a) => a.replace(/\./g, '\\.')).join('|')})([^a-z]|$)`;

/** Matched against the lower-cased location. */
const US_PLACE_RX = [
  word(['united states', 'usa', 'u.s.', 'america', 'us']),
  word(STATE_NAMES),
  word(CITIES),
].join('|');
/** Matched against the location as written: "Austin, TX", never ", or". */
const US_STATE_CODE_RX = `,\\s*(${STATE_CODES.join('|')})([^A-Za-z]|$)`;
/** Words that mean "from anywhere", removed before asking if any place is left. */
const REMOTE_WORDS_RX = '(remote|anywhere|worldwide|work from home|wfh)';

/** Letters of other alphabets, and the accented Latin that other languages put in titles. */
const NON_ENGLISH_CHAR_RX = '[À-ÖØ-öø-ɏͰ-῿぀-ヿ㐀-鿿가-힯]';
/** Function words of the Romance and German languages that English titles do not use. */
const NON_ENGLISH_WORD_RX = word(['de', 'da', 'para', 'und', 'für', 'les', 'des', 'del', 'uma', 'em']);

const toJs = (source, flags = '') => new RegExp(source, flags);
const JS = {
  usPlace: toJs(US_PLACE_RX),
  usCode: toJs(US_STATE_CODE_RX),
  remoteWords: toJs(REMOTE_WORDS_RX, 'g'),
  nonEnglishChar: toJs(NON_ENGLISH_CHAR_RX),
  nonEnglishWord: toJs(NON_ENGLISH_WORD_RX),
};

/** True when a posting's location puts it in the US, or names no place but "remote". */
function isUsPlace(location) {
  const raw = String(location || '');
  const lower = raw.toLowerCase();
  if (JS.usPlace.test(lower) || JS.usCode.test(raw)) return true;
  // "Remote" alone is a US board's default; an empty location is unknown, not foreign.
  return !lower.replace(JS.remoteWords, ' ').replace(/[^a-z]/g, '');
}

/** False for a title in another language. */
function isEnglishTitle(title) {
  const raw = String(title || '');
  return !JS.nonEnglishChar.test(raw) && !JS.nonEnglishWord.test(raw.toLowerCase());
}

/** Filters that make a request something other than the plain, unfiltered feed. */
const FEED_FILTERS = [
  'search', 'roleHint', 'location', 'locationType', 'employmentType', 'experienceLevel', 'salaryMin', 'salaryMax',
  'company', 'source', 'department', 'datePosted', 'skills', 'startup',
];
const isDefaultFeedQuery = (q = {}) => FEED_FILTERS.every((k) => !String(q[k] || '').trim());

/** The visitor's country from the edge (Cloudflare), as 'US', or '' when unknown. */
function visitorCountry(req) {
  const c = String((req && req.get && req.get('x-visitor-country')) || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : '';
}

/**
 * The rule for the default feed, or null when the request is not the default
 * feed. `keep` takes a posting's { title, location }.
 */
function defaultFeedScope(q, country) {
  if (!isDefaultFeedQuery(q)) return null;
  // `scope=all` is the visitor choosing every country; the language rule stays.
  const us = country === 'US' && q.scope !== 'all';
  return {
    scope: us ? { country: 'US', label: 'the United States' } : null,
    keep: (job) => isEnglishTitle(job.title) && (!us || isUsPlace(job.location)),
  };
}

module.exports = { isUsPlace, isEnglishTitle, isDefaultFeedQuery, visitorCountry, defaultFeedScope };
