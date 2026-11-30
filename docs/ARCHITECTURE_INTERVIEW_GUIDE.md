# ProfilleAI: Architecture and System Design Guide

Purpose: a single document to understand and explain the whole system in an interview. Every number and file name comes from reading the code on 2026-11-30. Items marked VERIFY should be checked against the live Render and Cloudflare dashboards before you state them as fact.

---

## 1. The 60-second pitch

ProfilleAI is an AI career platform for job seekers. A candidate talks to a voice and text career coach that builds their profile, then gets a live feed of real tech jobs ranked against that profile, a tailored resume and cover letter per job, interview prep, and an optional autonomous agent (ApplyPilot) that finds matching jobs and prepares or submits applications. A Chrome extension brings the same intelligence onto any job application page, and an MCP connector exposes it inside Claude.

Three ideas make it more than a wrapper around an LLM:

1. A job data pipeline that ingests thousands of boards continuously, filters scams, demotes ghost jobs, and ranks with hybrid semantic plus lexical search.
2. An AI layer where judgment lives in deterministic code (scoring, grounding checks, audits) and the model only does what it is good at, with cost metering and per-plan limits on every call.
3. A deferred-registration funnel: guests get the full coach experience, drafts stay in the browser, and an account is asked for only at the end.

---

## 2. System at a glance

```mermaid
flowchart TB
  subgraph Clients
    SPA[React SPA]
    EXT[Chrome Extension MV3]
    CLAUDE[Claude.ai via MCP connector]
  end

  subgraph Cloudflare
    CFW[Worker: SPA assets, /api proxy, SEO for bots, redirects]
  end

  subgraph Render
    API[Express API, Node 22]
    CRON[Cron + sweep worker]
    SUB[ApplyPilot submit worker, Puppeteer]
    PG[(PostgreSQL 18 + pgvector + pg-boss)]
  end

  subgraph External
    ANT[Anthropic Claude]
    OAI[OpenAI: embeddings, Realtime voice, Whisper, TTS]
    VOY[Voyage AI embeddings]
    STR[Stripe]
    RES[Resend email]
    CLD[Cloudinary files]
    ATS[Job boards: Greenhouse, Lever, Ashby, Workday, others]
    VAPI[Vapi phone screening]
  end

  SPA --> CFW --> API
  EXT --> API
  CLAUDE --> API
  SPA -. WebRTC audio direct .-> OAI
  API --> PG
  CRON --> PG
  SUB --> PG
  CRON --> ATS
  API --> ANT
  API --> OAI
  API --> VOY
  API --> STR
  API --> RES
  API --> CLD
  API --> VAPI
  SUB --> ATS
```

Deployment split: the frontend runs on a Cloudflare Worker with static assets. The backend, worker processes and database run on Render (Oregon). Cloudflare proxies `/api/*` to `api.profilleai.com`, so the browser only ever talks to one origin.

---

## 3. Backend

### 3.1 Stack
- Node 22, Express 4, CommonJS, Sequelize 6 on PostgreSQL (Render Postgres 18, internal network only, no public access).
- pgvector for embeddings, pg-boss for the job queue. Both live inside the same Postgres, so there is no Redis and no separate queue service.
- 64 Sequelize models, about 185 associations, 39 route files, about 100 service files.
- pino logging with secret redaction, Sentry for errors, a `/health` endpoint that reports the live git commit and AI model names.

### 3.2 Request lifecycle (order matters)
1. Trust proxy, helmet (strict CSP, HSTS one year with preload, frame deny).
2. CORS allowlist from env. Localhost allowed only outside production. Chrome extension origins allowed only for known extension IDs.
3. Compression (skipped for the streaming `/mcp` endpoint).
4. Stripe webhook mounted BEFORE the JSON parser, because signature verification needs the raw body.
5. JSON parser (1 MB), request logging.
6. Global rate limiter: 600 requests per 15 minutes per IP, plus a strict limiter and an AI limiter (20 per minute).
7. Routers with per-route middleware: `auth`, `optionalAuth`, `requireVerifiedEmail`, `admin`, and feature-flag guards.
8. `aiRateLimiter(feature)`: plan and credit enforcement before any model call.
9. Sentry handler, then a central error handler that maps Sequelize errors to clean 400s and hides internals in production.

A detail worth telling: the auth middleware distinguishes a bad token (401) from a database failure (503). Load testing showed that DB hiccups were logging users out, so a DB error now never clears a session.

### 3.3 Authentication
- Stateless JWT (7 days), bcrypt password hashes, Bearer header.
- Social login: Google, GitHub, LinkedIn (OIDC). Each has a login and a register variant.
- Email verification, password reset, disposable email blocking.
- Admin role with user impersonation (for support), shown with a banner in the UI.
- Guest mode: unauthenticated flows protected by hashed-IP limits (SHA-256 with a salt, so raw IPs are never stored).

### 3.4 Main API areas
| Area | Purpose |
|---|---|
| auth | signup, login, social, verify, reset |
| profiles, coach routes | profile CRUD, resume parse, the AI coach, job picks, voice session minting |
| tailoredProfiles, resume | per-job tailored resumes, PDF and DOCX output |
| externalJobs | public job search and browse, recommended, saved, match score, apply tracking |
| externalApplications | application tracker |
| applyPilot | the autonomous apply agent (flag gated) |
| interviewPrep, interviews | prep packs, stories, practice sessions |
| subscriptions, creditPacks, promo, referrals | billing and growth |
| careerContext | what the coach has learned, viewable and deletable by the user |
| admin | users, promos, AI usage, support |
| mcp and oauth | Claude connector and its OAuth 2.1 server |
| dormant, flag gated | recruiter surface, social feed, polls, messaging, agent arena, phone screening |

Gated routes are simply not mounted, so they return 404 when the flag is off. The product launched candidate-only; the recruiter and social sides are built but switched off.

### 3.5 Data model (clusters)
- Core: User, Profile (with an embedding vector), TailoredProfile, CareerContext.
- Jobs: ExternalJob (the ingested corpus), ATSBoard (one row per company job board), Company, SavedJob, ExternalApplication, BlockedCompany.
- ApplyPilot: Config, Application, Credential, TrainingMemory, TrainingMessage.
- Billing and AI usage: Subscription, CreditPack, PromoCode, PromoRedemption, AIApiCall (every model call), GuestAIUsage, AiAnalysisCache.
- Interview: InterviewPrep, Story, PracticeSession, CodeAttempt.

### 3.6 Background processing (three separate processes)
| Process | What it does |
|---|---|
| API (web service) | serves requests, hosts the ApplyPilot prep worker |
| Cron and sweep worker | job sync every 15 min, weekly board discovery, board import every 10 min, ApplyPilot scout every 10 min, daily 8am digest, hourly profile reminders, plus the sweeps (embedding backfill, requirements extraction, ghost scan, retention) |
| Submit worker | headless Chrome (Puppeteer) that submits ApplyPilot applications, concurrency 1 |

Why separate: an early design ran cron and Chrome inside the API. It caused deadlocks and out-of-memory crashes, and Chrome inside the API took production down on 2026-11-23. The fix was to keep the API lean and push heavy or risky work to dedicated processes. Sweeps are serialized through a single promise queue so only one touches the database at a time.

### 3.7 Resilience decisions
- Sequelize retries only transient socket drops, not statement timeouts (avoids retry storms). 15 second statement timeout, pool of 2 to 10.
- Boot-time schema migrations are idempotent "ensure" scripts guarded by a lock. The critical one is awaited before the server starts listening, so a failed migration keeps the old release serving.
- Production never runs `sequelize.sync`.
- Graceful shutdown drains in-flight work with a 15 second cap.
- Metering and guest limiting fail open: observability must never break a user request.
- Startup recovery resets ApplyPilot rows stuck mid-flight.
- Feature flags plus email allowlists for staged rollouts.

---

## 4. Job data pipeline (the core asset)

### 4.1 Ingestion
- Sources: Greenhouse, Lever, Ashby, Workday (public CXS API), Amazon, RemoteOK, We Work Remotely RSS, Adzuna, JSearch, TheirStack, and Hacker News "Who is hiring". Each board is an `ATSBoard` row. (SmartRecruiters is only recognized as an apply URL pattern, it is not an ingestion source.)
- Scheduling: a sync every 15 minutes with an adaptive per-board interval that doubles when a board is quiet (up to 24 hours). Per-platform concurrency caps keep a run polite and bounded.
- Large board responses are parsed as streams (`stream-json`) to avoid heap spikes.
- Writes use batched `INSERT ... ON CONFLICT (source, externalId) DO UPDATE`, which makes re-syncs idempotent.
- Board health: five consecutive failures deactivate a board's jobs; a 404 means the company is gone.
- Discovery: a weekly crawl of YC and Getro VC portfolios finds new startup boards. A separate importer validates candidates and promotes them while under a cap of 750 active boards.
- Quality gates: only companies with a real US tech team are kept.

### 4.2 Trust filters
- Scam detector: deterministic regex heuristics at ingest. A company dominated by flagged postings is auto-blocked.
- Ghost job detector: scores postings nobody is really hiring for, using behavioral signals only: how long a job has been continuously listed, a re-stamped posted date, and evergreen language such as "talent pool". It demotes and filters, and never deletes. It deliberately ignores posting volume per company, because big employers genuinely have thousands of roles.

### 4.3 The `effectivePostedAt` trick
The feed sorts by a database column maintained by a BEFORE INSERT OR UPDATE trigger, `LEAST(COALESCE(postedAt, createdAt), createdAt)`. Application code never writes it. This stops a newly added board's back catalogue, or a bulk edit, from flooding the top of the feed. One setting, `JOBS_MAX_AGE_DAYS=30`, drives the feed window, freshness and retention, because three separate numbers had drifted apart before.

### 4.4 Search and ranking
- Hybrid retrieval: pgvector cosine similarity (HNSW index, OpenAI `text-embedding-3-small` at 512 dimensions) plus a recency arm plus Postgres full-text search (a generated `tsvector` column with a GIN index, title weighted higher).
- Raw cosine has a narrow useful range, so it is rescaled before blending. Final score is relevance (weight 0.8) plus freshness, blended with a lexical title match.
- Deterministic filters afterwards for location, seniority and role family.
- Profiles are embedded too. Recruiter-side candidate search uses Voyage `voyage-3-lite`.
- Match score shown to the user is deterministic: `100 x coverage x roleFit x seniorityFactor x recencyFactor`. Because it multiplies, zero skill coverage means zero score. A cheap model (Haiku) reads each job's requirements once, about $0.002 per job, and the result is shared by all users.

---

## 5. AI architecture

### 5.1 Models and routing
- Anthropic Claude via one wrapper, `services/ai/core.js`: `callAI` for single calls and `callAgent` for a tool loop (max 3 rounds, then a forced final answer).
- Sonnet 5.5 for quality-critical work (resume parse and tailor, job match, interview prep, ApplyPilot drafting). Haiku 4.5 for cheap, frequent work (coach turns, cover letters, requirements extraction, gap analysis).
- OpenAI for embeddings, Whisper and TTS, Realtime voice, and a GPT-4o fallback in the resume parser if Claude is overloaded.
- The wrapper absorbs model quirks: drops `temperature` for Claude 5 models (they reject it), handles responses that start with a thinking block, and learns per model how to turn adaptive thinking off.

### 5.2 The coach agent
- A typed-turn tool loop. Tools do not act themselves, they record `actions` for the page to perform: start a voice call, offer a resume import, offer account creation, look up a feature, go back a step.
- `look_up_feature` reads a fact table derived from code, so the model cannot invent plan limits.
- The flow is stage-driven: the application asks the questions, the AI never decides the next question. This keeps behavior predictable.
- Guardrails live in a prompt module. A scripted eval (`coachAgentEval.js`) replays conversations against the real model and checks which actions the coach took, not its wording. It is the gate before moving the coach to a newer model.

### 5.3 Reliability patterns for LLM output
- `safeParseJSON`: direct parse, strip markdown fences, regex extract, then fallback.
- `repairTruncatedJSON`: closes unterminated strings and balances brackets when the model hits its token limit. Unit tested.
- Deterministic audits after the model: grounding checks against the source resume, draft audits, and whitelisting of the fields the model may change.
- Output cleanup strips em dashes and non-breaking spaces.
- Retries with exponential backoff, 60 second timeout.

### 5.4 Cost control and metering
- `aiMeter` wraps every Anthropic and OpenAI client call and records tokens, cache tokens, cost and latency per user and feature into `AIApiCall`. It uses `AsyncLocalStorage` for attribution, so about 90 call sites needed no changes. It never throws.
- `aiLimits.js` defines per-tier, per-feature limits over lifetime, daily, weekly or monthly windows. Examples: free tier gets 3 lifetime tailored resumes; Pro gets 50 per month.
- Overflow is covered by one-time credit packs deducted FIFO, and promo codes.
- Analyses are cached so a cache hit costs no quota.
- Plans: Free, Pro ($14.99), Pro+ ($29.99), plus a legacy Starter tier.

### 5.5 Voice
- Coach voice uses OpenAI Realtime over WebRTC. The server only mints a short-lived, single-use client secret. Audio goes browser to OpenAI directly and never touches our servers.
- Voice tools write to the draft with field names checked against an allowlist. The session carries its time limit.
- Limits by tier: guests one 5 minute call per IP per day, free one lifetime 10 minute call, paid tiers monthly minutes. (Guest caps were lifted for testing on 2026-11-05, VERIFY they have been re-enabled.)
- Recruiter phone screening is a separate path on Vapi with signed webhooks.

---

## 6. ApplyPilot (autonomous apply agent)

Flow:
1. User sets criteria (titles, seniority, locations, salary, daily limit) and starts it.
2. Scout runs every 10 minutes, pulls up to 200 recent candidate jobs per user, scores them with the deterministic scorer, and inserts applications above a threshold.
3. Prep worker (Claude) drafts a tailored resume, cover letter and form answers. Contact answers come from the account, never the model. Sensitive or legal questions use only the candidate's own prior answers.
4. User reviews and presses Send.
5. Submit worker picks an adapter by URL (Greenhouse, Lever, Ashby, Workday, Amazon), drives headless Chrome, uploads the resume, answers the form, and records a screenshot to Cloudinary.

Design points:
- Queue is pg-boss on Postgres with retries and a 2 hour expiry. Submit concurrency is 1.
- State machine: scouting, pending, preparing, prepared, approved, submitting, submitted, needs_attention, failed. A job stuck in `submitting` goes to `needs_attention` and is never blindly resent, because the form may already have gone through.
- Credentials for ATS accounts are encrypted at rest (AES-256-GCM) and handled entirely server side. The UI never asks for them.
- Gated to Pro+ and behind feature flags with an email allowlist.

Tell the incident story: Chrome inside the API process crashed production, so the sender was split into its own worker. That is a good example of learning from failure.

NOTE: the repo README describes a hybrid default (prepare, user submits) while your notes say fully automated. VERIFY which mode is live (`applyPilotAutoSubmit` flag and the Render worker status) before describing it.

---

## 7. Frontend

- React 18, Vite 5, TypeScript (gradual migration, strict off), MUI plus styled-components, react-router 6, axios. About 167k lines.
- Code splitting by route. About 80 routes, only Home, Login and Register load eagerly. `lazyWithReload` forces a reload if a chunk fails to load after a deploy.
- State: three React contexts (Auth, Toast, BackgroundTasks for long AI jobs) and local state. No Redux or React Query, by choice: server state is simple and mostly fetch-on-page.
- API client: one axios instance, JWT in a request interceptor. The response interceptor refreshes the credits badge after AI calls, shows a global error banner, and is deliberately conservative about 401: it will not log a user out on network errors or on requests racing a cold start, only `/auth/me` is the authority.
- Cold start handling: user and token are cached in localStorage and the UI renders instantly, then revalidates in the background.
- Guest mode: a versioned profile draft in localStorage, never sent to the server until signup. No guest personal data sits in Postgres. On registration a coach-built draft auto-publishes.
- Feature flags at build time (`VITE_ENABLE_*`) gate recruiter, feed and arena surfaces.
- Big feature areas: ProfileCoach (voice and text onboarding), CandidateJobs (feed, match, ghost flags), tailoring and cover letter flows, InterviewPrep, ApplyPilot UI, Pricing and Stripe, Admin.
- Business logic is extracted into pure modules and unit tested with Node's built-in test runner.

### Edge layer (Cloudflare Worker, `worker.js`)
- Canonical redirects (http to https, apex to www), legacy URL redirects.
- Proxies `/api/*` to the backend (including multipart bodies), and injects the visitor's country as a trusted header for geo-seeding the job board, stripping any client-supplied value.
- Serves assets with immutable caching for hashed files, real 404s for missing assets (never the SPA shell under a `.js` URL), and no-cache plus security headers on HTML.
- SEO: the app is a client-rendered SPA, so for known crawlers (Googlebot, GPTBot, ClaudeBot, PerplexityBot and others) the Worker rewrites title, description, canonical and Open Graph tags per route using `HTMLRewriter`. Honest framing: this is meta-tag rewriting, not full prerendering.
- A route allowlist (`spaRoutes.js`) with a test that fails the build if a route in `App.jsx` is missing from it, so unknown URLs return a true 404.

---

## 8. Chrome extension (Manifest V3)

- Vite plus React plus TypeScript, three surfaces: background service worker, content script, side panel UI (plus popup and onboarding).
- The content script is built as a separate single-file bundle. Reason: in the shared build, a hoisted shared chunk added an `import` to the content script, which silently killed it on every page. A build guard and test now fail the build if that happens.
- Messaging: a typed message switch (about 60 message types) between content script, side panel and background. The web app syncs login to the extension through `externally_connectable` and postMessage, so signing in on the site signs in the extension.
- MV3 service workers are killed at any time, so long-running work and pending logins are persisted in `chrome.storage` and interrupted tasks are swept on boot.
- What it does on a job page: detects the page (Greenhouse, Lever, Workday, Indeed, generic scraping), autofills forms with a field-rules engine, drafts answers to screening questions with an "answer memory" that learns from the user's past answers, scores job fit, tailors the resume, generates the cover letter, and saves the application to the tracker. It never auto-submits.
- The background worker calls the production API directly with the JWT.

---

## 9. MCP connector (Claude.ai integration)

- Streamable HTTP at `/mcp`, built on the official MCP SDK. Nine tools: search jobs, get job details, list tailored resumes, interview prep, portfolio, resume downloads, plus recruiter-only candidate search and connect.
- Returns both Markdown and structured content, with embedded interactive card UIs.
- Full OAuth 2.1 authorization server: PKCE S256, dynamic client registration (RFC 7591), and the metadata documents (RFC 9728 and 8414). It is stateless: authorization codes and refresh tokens are signed JWTs, so no new tables were needed. The access token is a normal app JWT.
- It calls the same service layer as the REST API, so behavior is identical across surfaces.

---

## 10. Third-party integrations (summary)

| Service | Used for |
|---|---|
| Anthropic | all text intelligence, web research tool |
| OpenAI | embeddings, Realtime voice, Whisper, TTS, fallback model |
| Voyage AI | profile embeddings for candidate search |
| Stripe | subscriptions, credit packs, signed webhooks |
| Resend (nodemailer fallback) | transactional and digest email |
| Cloudinary | avatars, resume PDFs, apply screenshots |
| Vapi | recruiter phone screening (dormant) |
| Google, GitHub, LinkedIn | login |
| Sentry, pino | errors and logs |
| Cloudflare | hosting, edge, SEO |
| Render | API, workers, Postgres |

---

## 11. Quality, testing and delivery

- Tests: Node's built-in runner. About 38 backend test files (about 725 cases), 29 frontend files, 10 extension files. They cover pure logic and services. There are no frontend component tests or browser end to end tests.
- CI: syntax check on all entrypoints, boots the backend against Postgres with pgvector, runs a smoke test of the candidate surface. The smoke test can also run against production.
- Deploy: no staging. Backend deploys by git push to Render, frontend by a separate `wrangler deploy`. Changes are verified on production, using feature flags and allowlists to limit blast radius. Prod DB is unreachable from dev.
- Load testing: about 190 requests per second ceiling, CPU bound on one instance. Two bugs found and fixed, including the auth-versus-DB-error logout issue.

---

## 12. Trade-offs you can defend

| Decision | Why | Cost |
|---|---|---|
| Postgres for everything (queue, vectors, search) | one system to run and back up, transactional with app data | scale ceiling lower than dedicated systems, so sweeps are serialized |
| No Redis, in-memory LRU cache | simple and cheap | cache is per process and lost on restart |
| Stateless JWT, 7 day expiry, no refresh flow | simple, works for extension and MCP | cannot revoke a single token before expiry |
| Separate workers from the API | stability, isolates Chrome and heavy sweeps | more deploy units to keep in sync (secrets must match) |
| Deterministic scoring, LLM only where needed | predictable, cheap, testable | less flexible than model judgment |
| Haiku for volume, Sonnet for quality | cost control | routing table to maintain |
| Client-rendered SPA with edge meta rewrite | fast to build, cheap hosting | not true SSR, crawlers see an empty shell body |
| Deferred registration, drafts in localStorage | higher conversion, no guest PII stored | draft lost if the browser storage is cleared |
| Demote ghost jobs, never delete | reversible, explainable | corpus keeps some noise |

---

## 13. Honest weaknesses (know these before they ask)

- No refresh tokens, no token revocation.
- Vapi webhook signature check is optional if the secret is not set; guest IP salt has a fallback chain ending in a hardcoded string; Stripe falls back to a placeholder key if unset. Worth hardening.
- About 140 ad-hoc scripts in `backend/scripts` plus a couple of stray files at the backend root (`_tmpGhostRun.js`, `dcheck.js`) need cleanup.
- Frontend TypeScript is partial (strict off), no component or e2e tests, no service worker, no i18n.
- `frontend/applypilot-server` is a deprecated scaffold that can be deleted. `services/APPLYPILOT.md` has stale text about credentials.
- Node version mismatch: `package.json` says 22, the Dockerfile and CI use 20.
- Some sweeps ship disabled (`ENABLE_JOB_RETENTION=false`, ghost scan opt in). VERIFY what is on in production.
- Single API instance is the throughput ceiling.

---

## 14. Likely interview questions and short answers

**How do you handle LLM unreliability?** Retries with backoff, timeouts, a fallback provider for parsing, tolerant JSON parsing with truncation repair, deterministic audits after the model, and an eval harness that checks actions instead of wording.

**How do you control AI cost?** Every call is metered per user and feature, model choice is routed by feature, per-plan limits are enforced before the call, results are cached, and expensive extraction (job requirements) is done once and shared.

**How does job search work?** Hybrid: vector similarity plus full-text plus recency, rescaled and blended, then deterministic filters. Match score is a multiplicative deterministic formula.

**How do you keep the feed trustworthy?** Scam filter at ingest, ghost score for stale or evergreen postings, board health tracking, and a trigger-maintained effective date so the sort is consistent.

**What was your hardest production incident?** Chrome inside the API crashed prod on 2026-11-23. Fixed by moving submission to a dedicated worker, adding recovery for stuck rows, and never resending after an interruption.

**How would you scale it?** Add API replicas (stateless JWT makes that easy), move the in-memory cache to Redis, read replica for search, split search into its own service if Postgres becomes the bottleneck, and move voice and heavy AI work to async queues.

**How is the extension secure?** Minimal message surface, typed messages, externally connectable restricted to the product's own domains, JWT only, never auto-submits.

**Why Cloudflare in front of Render?** Edge caching and redirects, a single origin for the browser, bot SEO rewriting, and country detection for geo-seeding.
