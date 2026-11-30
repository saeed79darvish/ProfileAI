// Cloudflare Worker entry:
// 1. Proxy `/api/*` requests to the Render-hosted backend so the SPA can keep
//    using same-origin URLs (and avoids CORS / cookie issues).
// 2. Serve static assets from the frontend build for everything else, falling
//    back to /index.html for SPA client-side routes.
// 3. For known search-engine + AI crawlers, rewrite per-route <title>,
//    <meta description>, canonical, and OG tags on the SPA shell so that
//    bots which do NOT execute JavaScript still get unique, indexable
//    metadata for each public route.

import { isSpaRoute, LEGACY_REDIRECTS } from './spaRoutes.js';

const BACKEND_ORIGIN = 'https://api.profilleai.com';
const SITE_URL = 'https://www.profilleai.com';

// User-agent fragments matched case-insensitively. Includes major search
// engines and AI/answer-engine crawlers (GPTBot, ClaudeBot, PerplexityBot,
// Bingbot, Google-Extended, etc.) so those bots receive prerendered meta.
const BOT_UA_RE = /(googlebot|bingbot|slurp|duckduckbot|baiduspider|yandex|sogou|exabot|facebot|facebookexternalhit|twitterbot|linkedinbot|slackbot|telegrambot|whatsapp|discordbot|applebot|gptbot|oai-searchbot|chatgpt-user|claudebot|claude-web|anthropic-ai|perplexitybot|perplexity-user|google-extended|ccbot|bytespider|cohere-ai|youbot|meta-externalagent|amazonbot|petalbot|semrushbot|ahrefsbot|mj12bot)/i;

// Per-route SEO overrides. Add an entry per indexable public route.
const ROUTE_META = {
  '/': {
    title: 'ProfilleAI | AI Job Search Copilot: Career Coach, Job Matching & Resume Tailoring',
    description:
      'ProfilleAI is an AI copilot for your whole job search. Talk to an AI career coach to build your profile, get matched to live jobs, steer clear of ghost postings, and tailor your resume and cover letter to each role.',
  },
  '/pricing': {
    title: 'Pricing: Free, Pro & Pro+ Plans | ProfilleAI',
    description:
      'Simple pricing for ProfilleAI. Start free with AI resume tailoring; upgrade to Pro for higher tailoring limits, more AI cover letters, and more live voice coach time.',
  },
  '/extension': {
    title: 'ProfilleAI Chrome Extension: Apply to Any Job, Anywhere',
    description:
      'The ProfilleAI Chrome extension autofills applications, drafts AI answers to screening questions, and tailors your resume on Greenhouse, Workday, Lever, and any career page.',
  },
  '/jobs': {
    title: 'Browse Jobs: Curated Roles with AI Matching | ProfilleAI',
    description:
      'Browse jobs curated for your profile. ProfilleAI ranks every role by fit, flags likely ghost jobs, and surfaces AI-suggested resume edits before you apply.',
  },
  '/browse-profiles': {
    title: 'Browse Candidate Profiles: AI Recruiter Matching | ProfilleAI',
    description:
      'Recruiters: discover vetted candidates with AI-ranked matches, resume keyword highlights, and one-click outreach. Candidates: get found by hiring teams.',
  },
  '/feed': {
    title: 'Career Feed: Community, Polls & Achievements | ProfilleAI',
    description:
      'The ProfilleAI career feed: real wins, polls, and conversations from candidates, recruiters, and founders shaping the future of hiring.',
  },
  '/blog': {
    title: 'Blog: AI Career, Resume & Negotiation Insights | ProfilleAI',
    description:
      'Guides on AI resume tailoring, applying to jobs faster, salary negotiation, and how candidates and recruiters win with AI.',
  },
  '/login': {
    title: 'Log in | ProfilleAI',
    description: 'Log in to your ProfilleAI account.',
  },
  '/register': {
    title: 'Create your free ProfilleAI account',
    description:
      'Sign up free to build your profile with an AI career coach, tailor your resume to each job, and find roles you actually fit.',
  },
  '/privacy': {
    title: 'Privacy Policy | ProfilleAI',
    description: 'How ProfilleAI collects, uses, and protects your data.',
  },
  '/terms': {
    title: 'Terms of Service | ProfilleAI',
    description: 'The terms governing your use of ProfilleAI.',
  },
};

// Use Cloudflare's HTMLRewriter to inject route-specific meta into the
// static SPA shell without re-parsing or buffering the body.
function rewriteHtmlForBot(response, meta, canonicalUrl) {
  // Pass raw values: HTMLRewriter's setInnerContent (text mode) and
  // setAttribute already HTML-escape their input. Pre-escaping here would
  // double-encode ampersands (e.g. "&" -> "&amp;amp;").
  const title = meta.title;
  const description = meta.description;
  const canonical = canonicalUrl;

  return new HTMLRewriter()
    .on('title', {
      element(el) { el.setInnerContent(title); },
    })
    .on('meta[name="description"]', {
      element(el) { el.setAttribute('content', description); },
    })
    .on('meta[property="og:title"]', {
      element(el) { el.setAttribute('content', title); },
    })
    .on('meta[property="og:description"]', {
      element(el) { el.setAttribute('content', description); },
    })
    .on('meta[property="og:url"]', {
      element(el) { el.setAttribute('content', canonical); },
    })
    .on('meta[name="twitter:title"]', {
      element(el) { el.setAttribute('content', title); },
    })
    .on('meta[name="twitter:description"]', {
      element(el) { el.setAttribute('content', description); },
    })
    .on('link[rel="canonical"]', {
      element(el) { el.setAttribute('href', canonical); },
    })
    .transform(response);
}

// Detect requests for hashed build artifacts. Cloudflare must serve a real
// 404 for these (never the SPA fallback) so that:
//   - lazyWithReload() can detect chunk-load failures and force a reload, and
//   - the browser never receives an HTML body under a `.js`/`.css` URL,
//     which trips the strict-MIME script-loader and breaks the page.
const ASSET_PREFIXES = ['/assets/', '/static/'];
const ASSET_EXTENSIONS = /\.(js|mjs|css|map|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|webp|ico|json|txt|wasm|webmanifest)$/i;

function isAssetRequest(pathname) {
  if (ASSET_PREFIXES.some((p) => pathname.startsWith(p))) return true;
  return ASSET_EXTENSIONS.test(pathname);
}

// Patch headers on a response without consuming the body. Used to force
// browsers to revalidate index.html on every refresh so stale HTML (which
// references obsolete hashed chunks) cannot survive a deploy.
function withHeaders(response, headers, status) {
  const next = new Response(response.body, {
    status: status ?? response.status,
    statusText: status ? '' : response.statusText,
    headers: response.headers,
  });
  for (const [k, v] of Object.entries(headers)) next.headers.set(k, v);
  return next;
}

const NO_CACHE = {
  'Cache-Control': 'no-cache, no-store, must-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

// Sent on every HTML document. The API already sends its own.
const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=(self)',
};

// The Chrome extension iframes /resume/download?overlay=1 on top of whatever
// page the user is on, so that one route must stay frameable.
const FRAMEABLE_PATHS = ['/resume/download'];

function htmlHeaders(pathname) {
  const headers = { ...NO_CACHE, ...SECURITY_HEADERS };
  if (!FRAMEABLE_PATHS.includes(pathname)) {
    headers['X-Frame-Options'] = 'DENY';
    headers['Content-Security-Policy'] = "frame-ancestors 'none'";
  }
  return headers;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ---- Canonical origin redirect ----
    // Force every page request onto https://www.profilleai.com. Browsers (and
    // especially Google Identity Services / OAuth) refuse to run on insecure
    // http:// origins or on a non-authorized host, which surfaced as an
    // "origin mismatch" error when mobile users landed on http://...
    // or the bare apex domain. We exclude /api/* so non-GET API requests
    // aren't broken by a 301 dropping their body — those are proxied below.
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/api') {
      const canonicalHost = 'www.profilleai.com';
      const proto = request.headers.get('x-forwarded-proto') || url.protocol.replace(':', '');
      if (proto !== 'https' || url.hostname !== canonicalHost) {
        url.protocol = 'https:';
        url.hostname = canonicalHost;
        url.port = '';
        return Response.redirect(url.toString(), 301);
      }
      const legacy = LEGACY_REDIRECTS[url.pathname];
      if (legacy) {
        url.pathname = legacy;
        return Response.redirect(url.toString(), 301);
      }
    }

    // ---- API proxy ----
    if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
      const upstream = new URL(url.pathname + url.search, BACKEND_ORIGIN);
      const hasBody = !['GET', 'HEAD'].includes(request.method);
      // Reuse the original method, headers and body. Keep redirects manual so
      // they're passed back to the browser unchanged.
      // NOTE: when forwarding a streaming body in Cloudflare Workers we MUST
      // set `duplex: 'half'`, otherwise the body is silently dropped — this
      // was the cause of multipart/form-data uploads (resume, profile image)
      // arriving at the backend with no file payload and returning 500.
      // The visitor's country, from Cloudflare, so the API can start the job
      // board with jobs near them. Set here and never read from the browser's
      // own headers: a client-supplied value is overwritten or removed.
      const headers = new Headers(request.headers);
      const country = request.cf && request.cf.country;
      if (country && /^[A-Z]{2}$/.test(country)) headers.set('X-Visitor-Country', country);
      else headers.delete('X-Visitor-Country');
      const init = {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
        redirect: 'manual',
      };
      if (hasBody) init.duplex = 'half';
      return fetch(new Request(upstream.toString(), init));
    }

    // ---- Static asset / SPA fallback ----
    const ua = request.headers.get('user-agent') || '';
    const isBot = BOT_UA_RE.test(ua);
    const canonicalUrl = `${SITE_URL}${url.pathname}`;

    const response = await env.ASSETS.fetch(request);

    if (response.status !== 404) {
      // Force HTML documents to revalidate on every load. Hashed JS/CSS
      // under /assets/ change URL on every build, so they can be cached
      // forever. Set here because public/_headers is not applied to assets
      // served through the worker: they were going out as no-store, so every
      // visit re-downloaded the whole bundle.
      if (response.ok && url.pathname.startsWith('/assets/')) {
        return withHeaders(response, { 'Cache-Control': 'public, max-age=31536000, immutable' });
      }
      const ct = response.headers.get('content-type') || '';
      if (ct.includes('text/html')) {
        let html = withHeaders(response, htmlHeaders(url.pathname));
        const meta = ROUTE_META[url.pathname];
        if (isBot && meta) {
          html = rewriteHtmlForBot(html, meta, canonicalUrl);
        }
        return html;
      }
      return response;
    }

    // 404 from the static binding. For hashed assets we MUST surface the 404
    // so lazyWithReload triggers a reload — never serve index.html under a
    // `.js`/`.css` URL.
    if (isAssetRequest(url.pathname)) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    // SPA fallback for client-side routes. Fetch the root asset ("/") rather
    // than "/index.html": Cloudflare Static Assets' html_handling rewrites a
    // request for "/index.html" into a 307 redirect to "/", which we would
    // otherwise forward to the bot — causing every route to resolve to the
    // home page's metadata. Requesting "/" returns index.html with a 200.
    const rootUrl = new URL(url.toString());
    rootUrl.pathname = '/';
    const fallback = await env.ASSETS.fetch(new Request(rootUrl.toString(), request));
    // Unknown paths still get the SPA shell (it renders the not-found page),
    // but with a 404 status so crawlers stop indexing every typo as a page.
    const status = fallback.ok && !isSpaRoute(url.pathname) ? 404 : undefined;
    let withCache = withHeaders(fallback, htmlHeaders(url.pathname), status);
    // Bot hitting a client-side route: rewrite meta if we have an entry,
    // otherwise leave the global defaults from index.html in place (still
    // far better than the old empty shell).
    const meta = ROUTE_META[new URL(request.url).pathname];
    if (isBot && meta) {
      withCache = rewriteHtmlForBot(withCache, meta, canonicalUrl);
    }
    return withCache;
  },
};

