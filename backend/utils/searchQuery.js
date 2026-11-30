/**
 * Search-query → Postgres `to_tsquery` builder for the external-jobs search.
 *
 * WHY THIS EXISTS
 * ---------------
 * Postgres' text-search tokenizer splits on punctuation, so the SAME role
 * spelled three common ways produces three DIFFERENT token sets:
 *   "Frontend Engineer"   → frontend, engineer        (one token "frontend")
 *   "Front End Engineer"  → front, end, engineer      (two tokens)
 *   "Front-End Engineer"  → front, end, engineer      (hyphen splits)
 *
 * A naive `to_tsquery('frontend:* & engineer:*')` therefore MISSES every job
 * titled "Front End Engineer" / "Front-End Developer", and a search for
 * "Frontend Developer" misses "Frontend Engineer". On a small corpus this
 * silently halves the result set (observed: "Frontend Engineer" + Bay Area +
 * senior = 35, while the role-equivalent variants live in disjoint buckets).
 *
 * This builder normalizes the typed query into concept groups and expands each
 * recognized concept to an OR-group covering its spelling + role synonyms, so
 * recall captures the variants WITHOUT loosening into unrelated roles (we still
 * AND the distinct concepts together, and the caller still matches title/
 * company/department only — never the description).
 */

// ── Data-driven, multi-industry alias taxonomy ──────────────────────────────
//
// HOW TO EXTEND: just add a `syn(...)` line below. Each `syn(...)` call lists
// the surface phrases that mean the SAME concept; any of them TRIGGERS the
// group, and the whole set is OR-ed into the generated tsquery (recall), while
// DISTINCT concepts in a query are still AND-ed together (precision). No code
// changes are needed to cover a new role/industry — this is pure data.
//
// `syn('registered nurse', 'rn')` →
//    triggers: [['registered','nurse'], ['rn']]
//    expand:   same
//    so a search for "RN" finds "Registered Nurse" jobs and vice-versa.
//
// PRECISION NOTES:
//  • Multi-token phrases are AND-ed inside an alternative, so "registered nurse"
//    only matches when BOTH tokens are present — no loose "nurse" blow-out.
//  • Because concepts are AND-ed across a query, an abbreviation expansion can't
//    drag in unrelated roles on its own: "UI Designer" requires (ui-concept) AND
//    (designer), so a "React Engineer" (ui-concept but no "designer") won't match.
//  • Keep equivalences to genuinely-interchangeable role language. Avoid overly
//    generic single tokens (web/javascript/data/ops/support on their own) that
//    would erode precision more than they help recall.

// Tokenize a human phrase ("Front-End", "React.js") into sanitized lexemes the
// same way the query side does, so triggers line up with parsed query tokens.
function tokenizePhrase(s) {
  return String(s || '')
    .toLowerCase()
    .split(/[^a-z0-9+#.]+/)
    .map((t) => t.replace(/[^a-z0-9]/g, ''))
    .filter((t) => t.length >= 2);
}

// Build a symmetric concept group from a list of equivalent phrases: every
// phrase both triggers the group and is part of its expansion.
function syn(...phrases) {
  const toks = phrases.map(tokenizePhrase).filter((p) => p.length > 0);
  return { triggers: toks, expand: toks };
}

// A group that also finds the extra phrases without being triggered by them: a
// "Frontend Engineer" search finds full-stack roles, but a "Full Stack" search
// does not turn into a frontend one.
// A phrase ending in ":A" is matched in the posting's title only.
function widen(group, ...phrases) {
  const extra = phrases.map((p) => {
    const titleOnly = p.endsWith(':A');
    const toks = tokenizePhrase(titleOnly ? p.slice(0, -2) : p);
    return titleOnly ? toks.map((t) => `${t}:A`) : toks;
  }).filter((p) => p.length > 0);
  return { triggers: group.triggers, expand: [...group.expand, ...extra] };
}

const CONCEPT_GROUPS = [
  // ── Software / Engineering ────────────────────────────────────────────────
  // "Frontend" is a concept, not just a word: most frontend roles are titled by
  // their stack/surface (React/UI/Angular/Vue). Expand to those so a "Frontend
  // Engineer" search captures them. Excludes js/ts (Node backends).
  // Most Bay Area companies hire frontend engineers as "Software Engineer, Full
  // Stack" or "Software Engineer, Web": on 2026-11-30 a San Francisco "Frontend
  // Engineer" search found 21 jobs, the newest ten days old, while 39 full-stack
  // ones were posted that week. Expansion tokens match exactly, so "web" does
  // not catch web3 or WebRTC; it reads the title only (weight A), or every
  // engineer at Amazon Web Services would match.
  widen(syn('frontend', 'front end', 'react', 'angular', 'vue', 'svelte', 'ui', 'user interface'),
    'fullstack', 'full stack', 'web:A'),
  syn('backend', 'back end'),
  syn('fullstack', 'full stack'),
  syn('engineer', 'developer', 'programmer'),
  // "UI Architecture" is a search for UI architects; the stemmer keeps
  // "architectur" and "architect" apart, so the noun found nothing.
  syn('architect', 'architecture'),
  syn('devops', 'dev ops', 'sre', 'site reliability'),
  syn('mobile', 'ios', 'android'),
  syn('machine learning', 'ml'),
  syn('artificial intelligence', 'ai'),
  syn('data scientist', 'data science'),
  syn('data engineer', 'data engineering'),
  syn('data analyst', 'data analytics'),
  syn('qa', 'quality assurance', 'sdet', 'test engineer', 'quality engineer'),
  syn('security', 'infosec', 'information security', 'cybersecurity', 'appsec'),
  syn('ux', 'user experience'),

  // ── Product / Program / Project ───────────────────────────────────────────
  syn('product manager', 'product management', 'pm'),
  syn('program manager', 'program management', 'tpm', 'technical program manager'),
  syn('project manager', 'project management'),
  syn('product owner'),

  // ── Design ────────────────────────────────────────────────────────────────
  syn('designer', 'design'),
  syn('product designer'),
  syn('graphic designer'),

  // ── Marketing ─────────────────────────────────────────────────────────────
  syn('marketing', 'marketer'),
  syn('seo', 'search engine optimization'),
  syn('content strategist', 'content marketing'),

  // ── Sales / Customer ──────────────────────────────────────────────────────
  syn('account executive', 'ae'),
  syn('sales development', 'sdr', 'bdr', 'business development representative'),
  syn('customer success', 'csm'),
  syn('customer support', 'customer service'),

  // ── Healthcare ────────────────────────────────────────────────────────────
  syn('registered nurse', 'rn'),
  syn('nurse practitioner', 'np'),
  syn('licensed practical nurse', 'lpn', 'licensed vocational nurse', 'lvn'),
  syn('certified nursing assistant', 'cna'),
  syn('physician', 'doctor', 'md'),
  syn('medical assistant'),

  // ── Finance / Accounting ──────────────────────────────────────────────────
  syn('accountant', 'accounting'),
  syn('financial analyst', 'finance analyst'),
  syn('bookkeeper', 'bookkeeping'),
  syn('certified public accountant', 'cpa'),

  // ── HR / Recruiting ───────────────────────────────────────────────────────
  syn('human resources', 'hr'),
  syn('recruiter', 'recruiting', 'talent acquisition'),
  syn('people operations', 'people ops'),

  // ── Legal ─────────────────────────────────────────────────────────────────
  syn('attorney', 'lawyer', 'counsel'),
  syn('paralegal', 'legal assistant'),

  // ── Operations / Admin ────────────────────────────────────────────────────
  syn('administrative assistant', 'admin assistant', 'executive assistant'),
];

// Longest triggers first so multi-word phrases (e.g. "front end developer") are
// matched before their single-word prefixes.
const SORTED_GROUPS = CONCEPT_GROUPS
  .map((g) => ({
    ...g,
    triggers: [...g.triggers].sort((a, b) => b.length - a.length),
  }));

function sanitizeTokens(search) {
  return String(search || '')
    .toLowerCase()
    .split(/[^a-z0-9+#.]+/)
    .map((t) => t.replace(/[^a-z0-9]/g, ''))
    .filter((t) => t.length >= 2)
    .slice(0, 8); // cap so a giant paste can't blow up the query
}

// Render one concept group (list of token-array alternatives) into a tsquery
// fragment: `(front & end) | frontend` etc.
//
// Expansion tokens are matched EXACTLY, not as prefixes. They are canonical
// names we chose ourselves, not partial input someone is still typing, so a
// prefix here buys nothing and costs precision: `react:*` also matches
// "reactor", "reaction" and "reactive". That is not hypothetical — a nuclear
// "Reactor Engineering" department matched a Frontend Engineer search, scored a
// full-strength lexical hit, and put an Instrumentation and Controls Engineer
// at the top of a frontend candidate's feed at "65% · Strong match".
//
// Nothing real is lost: English stemming already collapses morphology, so exact
// `engineer` matches "Engineering" (both stem to 'engin') and exact `frontend`
// matches "Frontends". Prefix matching is still applied to tokens the USER
// typed (below), where a partial word genuinely is likely.
function renderGroup(alternatives) {
  const parts = alternatives.map((tokens) => {
    const anded = tokens.join(' & ');
    return tokens.length > 1 ? `(${anded})` : anded;
  });
  return parts.length > 1 ? `(${parts.join(' | ')})` : parts[0];
}

/* Concepts that name a software surface. An architect of one is, as far as
   postings go, a senior engineer of it: "Frontend Architect" postings are
   rare, "Staff Frontend Engineer" postings are not. */
const SURFACE_GROUPS = new Set(
  ['frontend', 'backend', 'fullstack', 'mobile', 'devops']
    .map((word) => SORTED_GROUPS.find((g) => g.triggers.some((t) => t.length === 1 && t[0] === word)))
);
const ARCHITECT_GROUP = SORTED_GROUPS.find((g) => g.triggers.some((t) => t[0] === 'architect'));
const ENGINEER_GROUP = SORTED_GROUPS.find((g) => g.triggers.some((t) => t[0] === 'engineer'));

/**
 * The query as concepts, in order: each is the tokens it was read from and
 * either the synonym group it matched or nothing (a plain word, matched as a
 * prefix). Exposed so a search that finds nothing can be retried without its
 * least telling word (see relaxedSearches).
 */
function parseSearchConcepts(search) {
  const tokens = sanitizeTokens(search);
  const concepts = [];
  let i = 0;
  while (i < tokens.length) {
    let matched = null;
    for (const group of SORTED_GROUPS) {
      for (const trigger of group.triggers) {
        if (
          trigger.length <= tokens.length - i &&
          trigger.every((tok, k) => tokens[i + k] === tok)
        ) {
          matched = { group, len: trigger.length };
          break;
        }
      }
      if (matched) break;
    }

    if (matched) {
      concepts.push({ tokens: tokens.slice(i, i + matched.len), group: matched.group });
      i += matched.len;
    } else {
      concepts.push({ tokens: [tokens[i]], group: null });
      i += 1;
    }
  }
  return concepts;
}

function renderConcept(concept, index, concepts) {
  if (!concept.group) return `${concept.tokens[0]}:*`;
  if (concept.group === ARCHITECT_GROUP && concepts.slice(0, index).some((c) => SURFACE_GROUPS.has(c.group))) {
    return renderGroup([...ARCHITECT_GROUP.expand, ...ENGINEER_GROUP.expand]);
  }
  return renderGroup(concept.group.expand);
}

/**
 * Build a `to_tsquery`-compatible string from a free-text job search, expanding
 * known role-spelling/synonym concepts. Distinct concepts are AND-ed; each
 * concept's variants are OR-ed. Tokens are sanitized to [a-z0-9]+ so the result
 * is always safe to pass to to_tsquery (also pass it via a bind, not inline).
 *
 * @param {string} search raw user query
 * @returns {string|null} a to_tsquery string, or null if nothing usable remains
 */
function buildJobSearchTsquery(search) {
  const concepts = parseSearchConcepts(search);
  if (concepts.length === 0) return null;
  return concepts.map(renderConcept).join(' & ');
}

/**
 * Narrower-to-wider retries for a search that matched nothing, as search
 * strings, best first. Every concept is AND-ed, so one word no posting title
 * uses ("UI Architecture Remote Lead") empties the page. A plain word goes
 * before a recognized role word, and later words before earlier ones: people
 * type the role first and the qualifiers after. Never down to nothing, and
 * never to a lone generic role word ("engineer") that would match half the
 * corpus.
 */
function relaxedSearches(search) {
  let concepts = parseSearchConcepts(search);
  const out = [];
  while (concepts.length > 1) {
    let drop = -1;
    for (let i = concepts.length - 1; i >= 0 && drop === -1; i -= 1) {
      if (!concepts[i].group) drop = i;
    }
    if (drop === -1) {
      for (let i = concepts.length - 1; i >= 0 && drop === -1; i -= 1) {
        if (concepts[i].group !== ENGINEER_GROUP) drop = i;
      }
    }
    if (drop === -1) break;
    concepts = concepts.filter((_, i) => i !== drop);
    if (concepts.length === 1 && concepts[0].group === ENGINEER_GROUP) break;
    out.push(concepts.map((c) => c.tokens.join(' ')).join(' '));
  }
  return out;
}

/**
 * The words a person actually typed, as title-only tsqueries for ranking.
 *
 * The search filter is deliberately wide: "product manager" matches every
 * title holding both words ("Product Marketing Manager"), and "frontend" also
 * matches React and UI titles. That is right for finding jobs and wrong for
 * ordering them, so a guest saw whatever was newest first. These two queries
 * let the caller order by how closely a TITLE says what was typed:
 *
 *   phrase  the typed words next to each other, in order ("Product Manager")
 *   inTitle every typed word somewhere in the title ("Software Engineer, Frontend")
 *
 * Both read the title only (weight A of searchTsvAB), so a company or
 * department hit never counts. Each typed concept accepts its own spellings
 * ("frontend", "front end") and, for engineer/developer, its job-title
 * synonyms, but not the stack words the filter widens with ("react"): a React
 * Native mobile role is a match, not the answer to "frontend engineer".
 *
 * @returns {{ phrase: string, inTitle: string }|null}
 */
function buildTitleBandQueries(search) {
  const concepts = parseSearchConcepts(search);
  if (concepts.length === 0) return null;

  const weighted = (tokens, joiner) => {
    const parts = tokens.map((t) => `${t}:A`);
    return parts.length > 1 ? `(${parts.join(joiner)})` : parts[0];
  };
  const render = (concept, joiner) => {
    if (!concept.group) return `${concept.tokens[0]}:*A`;
    const typed = concept.tokens.join('');
    const alternatives = concept.group === ENGINEER_GROUP
      ? concept.group.expand
      : concept.group.expand.filter((tokens) => tokens.join('') === typed);
    const own = alternatives.length > 0 ? alternatives : [concept.tokens];
    const rendered = own.map((tokens) => weighted(tokens, joiner));
    return rendered.length > 1 ? `(${rendered.join(' | ')})` : rendered[0];
  };

  return {
    phrase: concepts.map((c) => render(c, ' <-> ')).join(' <-> '),
    inTitle: concepts.map((c) => render(c, ' & ')).join(' & '),
  };
}

module.exports = { buildJobSearchTsquery, buildTitleBandQueries, relaxedSearches, parseSearchConcepts };
