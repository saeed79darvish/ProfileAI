const express = require('express');
const v8 = require('v8');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const pinoHttp = require('pino-http');
const path = require('path');
require('dotenv').config();

const logger = require('./utils/logger');

// Sentry must be initialized BEFORE any other imports so its instrumentation
// can patch express/http modules. No-op if SENTRY_DSN is unset (local dev).
const Sentry = require('@sentry/node');
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'development',
    release: process.env.SENTRY_RELEASE || undefined,
    tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE || '0.1'),
    profilesSampleRate: 0,
  });
}

const { sequelize } = require('./models');
const authRoutes = require('./routes/auth');
const profileRoutes = require('./routes/profiles');
const smartMatchRoutes = require('./routes/smartMatch');
const recruiterProfileRoutes = require('./routes/recruiterProfiles');
const projectRoutes = require('./routes/projects');
const subscriptionRoutes = require('./routes/subscriptions');
const { stripeWebhookHandler } = subscriptionRoutes;
const tailoredProfileRoutes = require('./routes/tailoredProfiles');
const resumeDownloadRoutes = require('./routes/resumeDownload');
const postRoutes = require('./routes/posts');
const followRoutes = require('./routes/follows');
const messageRoutes = require('./routes/messages');
const jobRoutes = require('./routes/jobs');
const agentArenaRoutes = require('./routes/agentArena');
const applyPilotRoutes = require('./routes/applyPilot');
const interviewRoutes = require('./routes/interviews');

const reputationRoutes = require('./routes/reputation');
const vapiWebhookRoutes = require('./routes/vapi');
const phoneScreeningRoutes = require('./routes/phoneScreening');
const notificationRoutes = require('./routes/notifications');
const referralRoutes = require('./routes/referrals');
const supportRoutes = require('./routes/support');
const kudosRoutes = require('./routes/kudos');
const pollsRoutes = require('./routes/polls');

const candidatesRoutes = require('./routes/candidates');
const invitationsRoutes = require('./routes/invitations');
const guestScreeningRoutes = require('./routes/guestScreening');const promoRoutes = require('./routes/promo');
const creditPackRoutes = require('./routes/creditPacks');
const externalApplicationRoutes = require('./routes/externalApplications');
const externalJobRoutes = require('./routes/externalJobs');
const harvestRoutes = require('./routes/harvest');
const adminRoutes = require('./routes/admin');
const errorHandler = require('./middleware/errorHandler');
const { globalLimiter } = require('./middleware/rateLimiters');
const authMiddleware = require('./middleware/auth');
const requireVerifiedEmail = require('./middleware/requireVerifiedEmail');
const featureFlags = require('./config/featureFlags');

// Initialize the call scheduler service
const callSchedulerService = require('./services/callSchedulerService');

const app = express();

// Trust the reverse proxy in front of the API (Render/Heroku/Nginx/Cloudflare).
// Without this, req.ip resolves to the proxy address for every request, which:
//   1) Collapses all users into a single express-rate-limit bucket, so the
//      auth limiters (login/register/forgot-password/resend-verification) get
//      exhausted globally and return 429 to everyone.
//   2) Triggers express-rate-limit v8's ERR_ERL_UNEXPECTED_X_FORWARDED_FOR
//      validation error when X-Forwarded-For is present.
// In production we trust the first hop (load balancer). In dev there's no
// proxy, so leaving it off is fine.
if (process.env.NODE_ENV === 'production') {
  // `1` = trust one proxy hop. Use a number (not `true`) so express-rate-limit
  // doesn't flag it as permissive.
  app.set('trust proxy', 1);
}

// Serve static files BEFORE helmet (to avoid CORP blocking images)
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  setHeaders: (res, path) => {
    // Allow cross-origin access for images
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  }
}));

// Middleware
app.use(helmet({
  // Backend serves JSON + /uploads only. Strict CSP — anything served from
  // here that needs scripts/styles/iframes should be added explicitly.
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"], // inline styles ok for error pages
      imgSrc: ["'self'", 'data:', 'blob:', 'https://res.cloudinary.com'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'", 'data:'],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: process.env.NODE_ENV === 'production' ? [] : null,
    },
  },
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  frameguard: { action: 'deny' },
  noSniff: true,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));
app.use(cors({
  origin: function(origin, callback) {
    // Allow requests with no origin (mobile apps, curl, server-to-server)
    if (!origin) return callback(null, true);

    const isProduction = process.env.NODE_ENV === 'production';

    // Base allowlist — local dev origins are only included when NOT in production
    const allowedOrigins = [
      ...(isProduction ? [] : [
        'http://localhost:3000',
        'http://localhost:3001',
        'http://127.0.0.1:3000',
        'http://127.0.0.1:3001',
      ]),
      ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean) : [])
    ];

    // Chrome extension origins — restrict to known extension IDs in production.
    // CHROME_EXTENSION_ID accepts a single ID or a comma-separated list, so the
    // unpacked dev build and the published Web Store build can both be allowed.
    if (origin.startsWith('chrome-extension://')) {
      const allowedExtIds = (process.env.CHROME_EXTENSION_ID || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (!isProduction || allowedExtIds.length === 0) {
        // Dev: allow any extension origin. Prod without IDs: log + reject.
        if (isProduction) {
          console.warn('[CORS] Rejected chrome-extension origin (CHROME_EXTENSION_ID not set):', origin);
          return callback(new Error('Not allowed by CORS'));
        }
        return callback(null, true);
      }
      if (allowedExtIds.some(id => origin === `chrome-extension://${id}`)) {
        return callback(null, true);
      }
      console.warn('[CORS] Rejected chrome-extension origin (not in allowlist):', origin);
      return callback(new Error('Not allowed by CORS'));
    }

    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    console.warn('[CORS] Rejected origin:', origin);
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true
}));

// gzip every response big enough to be worth it.
//
// Why this matters beyond latency: Render meters bandwidth on what leaves
// THIS process, not what the browser finally receives. All inbound Render
// traffic passes through Cloudflare, and Cloudflare was already gzipping at
// the edge — so users downloaded ~46KB of a jobs page while Render billed us
// for the full ~160KB the origin emitted. That 3.4x gap is pure waste and is
// what pushed the workspace past 70% of its bandwidth allowance.
//
// The `filter` opt-out exists because the Claude connector's MCP endpoint
// (mounted at /mcp when ENABLE_CLAUDE_CONNECTOR=true) speaks over
// StreamableHTTPServerTransport, which holds a response open to push
// server-to-client messages. Compression buffers writes to build a bigger
// deflate window, which would stall those messages until the buffer flushed.
// Everything else falls through to compression's own default filter, which
// already skips non-compressible content types and honours a `no-transform`
// Cache-Control.
app.use(compression({
  filter: (req, res) => {
    if (req.path === '/mcp' || req.path.startsWith('/mcp/')) return false;
    return compression.filter(req, res);
  },
}));

// Stripe webhook — MUST be mounted BEFORE express.json() so the raw body
// Buffer is preserved for signature verification.
app.post(
  '/api/subscriptions/webhook',
  express.raw({ type: 'application/json' }),
  stripeWebhookHandler
);

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(
  pinoHttp({
    logger,
    // Skip health-check noise.
    autoLogging: {
      ignore: (req) => req.url === '/health' || req.url === '/api/health',
    },
    customLogLevel: (req, res, err) => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    serializers: {
      req: (req) => ({ method: req.method, url: req.url, id: req.id }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  })
);

// Global rate limiter — applied after parsers so it covers the API surface.
// Per-route stricter limiters live inside individual routers.
app.use('/api', globalLimiter);

// Health check
app.get('/health', (req, res) => {
  /* The models are here because a model retirement has broken this app
     twice now — claude-3-5-haiku in February, Sonnet 4.5 this month — and
     both times the first question was "what is production actually running?"
     with no way to answer it but a deploy log. Model names are not secrets,
     and a dated snapshot still sitting here after a migration is the thing
     you want to find before Anthropic's deadline does. */
  const { DEFAULT_MODEL, HAIKU_MODEL } = require('./services/ai/core');
  /* The commit is here for the same reason the models are: "is my fix actually
     live?" had no answer but a deploy log. Pushing to main and seeing the push
     land on origin proves the REPO moved, not that production did — and this
     repo has a history of pushes that did not auto-deploy. Render exposes the
     deployed commit in RENDER_GIT_COMMIT, so a plain curl can now answer it.
     Not a secret: the repo it names is already the one being deployed. */
  const commit = process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || null;
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    models: { default: DEFAULT_MODEL, haiku: HAIKU_MODEL },
    build: {
      commit: commit ? commit.slice(0, 7) : 'unknown',
      branch: process.env.RENDER_GIT_BRANCH || null,
      startedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
    },
  });
});

// Routes
app.use('/api/auth', authRoutes);
// Mounted ahead of the profiles router so /api/profiles/coach/tailor-preview
// and /job-preview resolve here first.
app.use('/api/profiles/coach', require('./routes/coachTailor'));
app.use('/api/profiles/coach', require('./routes/coachJobs'));
app.use('/api/profiles', profileRoutes);
// Recruiter-only surfaces — gated by ENABLE_RECRUITER_SURFACE.
// Candidate-only launch keeps these dormant (no route mounted = 404).
if (featureFlags.recruiterSurface) {
  app.use('/api/smart-match', smartMatchRoutes);
  app.use('/api/recruiter-profiles', recruiterProfileRoutes);
}
app.use('/api/projects', projectRoutes);
app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/tailored-profiles', tailoredProfileRoutes);
// What the coach has learned about the candidate; theirs to see and delete.
app.use('/api/career-context', require('./routes/careerContext'));
app.use('/api/interview-prep', require('./routes/interviewPrep'));
app.use('/api/resume', resumeDownloadRoutes);
// Social feed API — gated by ENABLE_FEED (off by default for launch).
// Covers posts and their nested comments/likes/saved routes.
if (featureFlags.feed) {
  app.use('/api/posts', postRoutes);
}

// Claude.ai Custom Connector (MCP). Off by default; enable with
// ENABLE_CLAUDE_CONNECTOR=true. Exposes POST /mcp plus the OAuth 2.1
// endpoints (.well-known metadata, /oauth/*) that Claude drives to sign in.
if (featureFlags.claudeConnector) {
  const mountMcpOAuth = require('./oauth/mcpOAuth');
  mountMcpOAuth(app);
  const mountMcp = require('./mcp/transport');
  mountMcp(app);
}
app.use('/api/follows', followRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/jobs', jobRoutes);
app.use('/api/agent-arena', agentArenaRoutes);
// Defense in depth: ApplyPilot already runs authMiddleware at the router
// level, but we also block unverified emails before any handler runs so
// CLI / extension clients can't bypass the React PrivateRoute gate.
app.use('/api/applypilot', authMiddleware, requireVerifiedEmail, applyPilotRoutes);
app.use('/api/interviews', interviewRoutes);

app.use('/api/reputation', reputationRoutes);
if (featureFlags.recruiterSurface) {
  app.use('/api/vapi', vapiWebhookRoutes);
  app.use('/api/phone-screening', phoneScreeningRoutes);
}
app.use('/api/notifications', authMiddleware, requireVerifiedEmail, notificationRoutes);
app.use('/api/referrals', referralRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/kudos', kudosRoutes);
app.use('/api/polls', pollsRoutes);

if (featureFlags.recruiterSurface) {
  app.use('/api/candidates', candidatesRoutes);
  app.use('/api/guest-screening', guestScreeningRoutes);
  app.use('/api/harvest', harvestRoutes);
}
// Invitations router is mixed: recruiter creates them (/import/*, /bulk)
// but candidates accept them (/:token/*). Mount unconditionally and gate
// recruiter-only handlers inside the router.
app.use('/api/invitations', invitationsRoutes);
app.use('/api/credit-packs', creditPackRoutes);
app.use('/api/external-applications', externalApplicationRoutes);
// The candidate job-discovery surface is intentionally PUBLIC so logged-out
// visitors can browse jobs (acquisition funnel). Auth is applied per-route
// inside the router: read/browse endpoints use optionalAuth, while
// user-specific endpoints (/saved, /recommended, /:id/save, /check-saved,
// /health) declare authMiddleware + requireVerifiedEmail themselves.
app.use('/api/external-jobs', externalJobRoutes);
app.use('/api/harvest', harvestRoutes);
app.use('/api/admin', adminRoutes);

// Sentry error handler must come before our errorHandler but after all routes.
if (process.env.SENTRY_DSN) {
  Sentry.setupExpressErrorHandler(app);
}

// Error handler
app.use(errorHandler);

// Database connection and server start
const PORT = process.env.PORT || 5001;

const extractEmailDomain = (from) => {
  if (!from || typeof from !== 'string') return '';
  const match = from.match(/<([^>]+)>/);
  const addr = (match ? match[1] : from).trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  return at > -1 ? addr.slice(at + 1) : '';
};

const startServer = async () => {
  try {
    // Validate required environment variables.
    // DB_PASSWORD is optional (local dev may use trust auth).
    // DB_HOST/DB_NAME/DB_USER are not required when DATABASE_URL is set
    // (standard for managed Postgres: Render/Railway/Heroku/Neon/Supabase).
    const isProduction = process.env.NODE_ENV === 'production';
    const hasDatabaseUrl = !!process.env.DATABASE_URL;
    const baseRequired = hasDatabaseUrl
      ? ['JWT_SECRET']
      : ['JWT_SECRET', 'DB_HOST', 'DB_NAME', 'DB_USER'];
    // Stripe is intentionally NOT required: paymentService and creditPacks
    // routes fall back to placeholder mode and surface a friendly "payments
    // not configured" message. The candidate-only launch ships without
    // billing; recruiter/paid flows can be enabled later by setting
    // STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in the environment.
    const prodRequired = [
      'OPENAI_API_KEY',
      'CLOUDINARY_CLOUD_NAME',
      'CLOUDINARY_API_KEY',
      'CLOUDINARY_API_SECRET',
      'ALLOWED_ORIGINS',
      'FRONTEND_URL',
    ];
    const requiredEnvVars = isProduction
      ? [...baseRequired, ...prodRequired]
      : baseRequired;

    const missingRequired = requiredEnvVars.filter(v => !process.env[v]);
    if (missingRequired.length > 0) {
      console.error(`\u274C CRITICAL: Missing required env vars: ${missingRequired.join(', ')}`);
      process.exit(1);
    }

    // Brand-safe email validation: when STRICT_BRAND_FROM is enabled,
    // refuse startup unless sending is locked to Resend with a non-webmail domain.
    if (process.env.STRICT_BRAND_FROM === 'true') {
      const provider = (process.env.EMAIL_PROVIDER || 'auto').toLowerCase();
      const from = process.env.EMAIL_FROM || '';
      const domain = extractEmailDomain(from);
      const blockedDomains = new Set([
        'gmail.com', 'googlemail.com', 'yahoo.com', 'outlook.com',
        'hotmail.com', 'icloud.com', 'live.com', 'aol.com', 'resend.dev'
      ]);

      const brandErrors = [];
      if (provider !== 'resend') {
        brandErrors.push('EMAIL_PROVIDER must be "resend" when STRICT_BRAND_FROM=true');
      }
      if (!process.env.RESEND_API_KEY) {
        brandErrors.push('RESEND_API_KEY is required when STRICT_BRAND_FROM=true');
      }
      if (!from || !domain) {
        brandErrors.push('EMAIL_FROM must be set, e.g. "ProfilleAI <no-reply@your-domain.com>"');
      } else if (blockedDomains.has(domain)) {
        brandErrors.push(`EMAIL_FROM domain must be a verified custom domain, not ${domain}`);
      }

      if (brandErrors.length > 0) {
        console.error(`\u274C CRITICAL: Invalid branded-email configuration:\n - ${brandErrors.join('\n - ')}`);
        process.exit(1);
      }
    }

    // Email delivery visibility: print the resolved sender domain/provider at boot.
    {
      const provider = (process.env.EMAIL_PROVIDER || 'auto').toLowerCase();
      const from = process.env.EMAIL_FROM || '';
      const domain = extractEmailDomain(from) || '(not set)';
      const strictBrand = process.env.STRICT_BRAND_FROM === 'true';
      console.log(`✓ Email sender config: provider=${provider} strictBrand=${strictBrand} fromDomain=${domain}`);
    }

    // JWT_SECRET strength check. A weak secret undermines every token in
    // the system. In production we require at least 32 chars (~256 bits)
    // and reject the obvious placeholder values that ship in examples.
    const jwtSecret = process.env.JWT_SECRET || '';
    const weakJwtPlaceholders = new Set([
      'your_jwt_secret_here',
      'your_jwt_secret',
      'changeme',
      'secret',
      'jwt_secret',
    ]);
    if (jwtSecret.length < 32 || weakJwtPlaceholders.has(jwtSecret.toLowerCase())) {
      const msg = `JWT_SECRET is weak (length=${jwtSecret.length}). Use at least 32 random chars (e.g. \`openssl rand -hex 32\`).`;
      if (isProduction) {
        console.error(`\u274C CRITICAL: ${msg}`);
        process.exit(1);
      } else {
        console.warn(`\u26A0\uFE0F  ${msg}`);
      }
    }

    // Warn about feature-specific env vars that aren't strictly required.
    const optionalProdWarn = [
      'OPENAI_API_KEY',
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'CLOUDINARY_CLOUD_NAME',
    ];
    if (!isProduction) {
      const missingOptional = optionalProdWarn.filter(v => !process.env[v]);
      if (missingOptional.length > 0) {
        console.warn(`\u26A0\uFE0F  Feature env vars not set (some features disabled): ${missingOptional.join(', ')}`);
      }
    }

    // Validate required VAPI environment variables for phone screening
    const vapiEnvVars = ['VAPI_API_KEY', 'VAPI_PHONE_NUMBER_ID'];
    const missingVapiVars = vapiEnvVars.filter(v => !process.env[v]);
    if (missingVapiVars.length > 0) {
      console.warn(`⚠️  Missing VAPI environment variables: ${missingVapiVars.join(', ')}`);
      console.warn('   Phone screening calls will not work until these are configured.');
    } else {
      console.log('✓ VAPI environment variables configured');
    }
    
    // Test database connection
    await sequelize.authenticate();
    console.log('✓ Database connection established successfully');

    // Idempotent, additive enum backfill. Several AI routes record usage with
    // featureType values that were missing from enum_AIUsages_featureType,
    // causing "invalid input value for enum" errors in prod. ALTER TYPE ...
    // ADD VALUE IF NOT EXISTS is purely additive (never drops/renames), so
    // it's safe to run on every boot — unlike sequelize.sync. Wrapped so a
    // failure here can never block the server from starting.
    try {
      const { up: addAIUsageFeatureTypes } = require('./scripts/migrations/addAIUsageFeatureTypes');
      await addAIUsageFeatureTypes();
    } catch (err) {
      console.warn('⚠️  AIUsage featureType enum backfill skipped:', err.message);
    }

    // AI provider call log (real tokens + cost per call) for the admin usage dashboard.
    try {
      const { up: ensureAIApiCallsTable } = require('./scripts/migrations/ensureAIApiCallsTable');
      await ensureAIApiCallsTable();
    } catch (err) {
      console.warn('⚠️  AIApiCalls table ensure skipped:', err.message);
    }

    // Idempotent, additive column add for the daily job-match digest email's
    // opt-out flag (Users.jobDigestOptOut). Production skips sequelize.sync,
    // so this additive ALTER ... ADD COLUMN IF NOT EXISTS is how the column
    // reaches prod on a git-push deploy. Wrapped so a failure can't block boot.
    try {
      const { up: addUserJobDigestOptOut } = require('./scripts/migrations/addUserJobDigestOptOut');
      await addUserJobDigestOptOut();
    } catch (err) {
      console.warn('⚠️  Users.jobDigestOptOut column ensure skipped:', err.message);
    }

    // Same pattern for Users.profileReminderSentAt, the once-only marker for
    // the "finish your profile" email (services/profileReminderService.js).
    try {
      const { up: ensureUserProfileReminderSentAt } = require('./scripts/migrations/ensureUserProfileReminderSentAt');
      await ensureUserProfileReminderSentAt();
    } catch (err) {
      console.warn('⚠️  Users.profileReminderSentAt column ensure skipped:', err.message);
    }

    // Same pattern for Users.aiOnboardingCompleted — the User model declares
    // this column, so every User.find* that includes it (auth middleware,
    // /api/resume/preview, etc.) errors with `column ... does not exist` if
    // the DB is missing it. This was the actual cause of the mobile Download
    // Resume "Preview failed to load" bug.
    try {
      const { up: ensureUserAiOnboardingCompleted } = require('./scripts/migrations/ensureUserAiOnboardingCompleted');
      await ensureUserAiOnboardingCompleted();
    } catch (err) {
      console.warn('⚠️  Users.aiOnboardingCompleted column ensure skipped:', err.message);
    }

    // Same pattern for Users.linkedinId — the User model declares this column
    // for the LinkedIn OAuth "Sign in with LinkedIn using OpenID Connect"
    // flow. Without it, POST /api/auth/linkedin and /api/auth/linkedin/register
    // both return 500 (`column "linkedinId" does not exist`) the moment they
    // try to look up an existing user by their LinkedIn `sub` id.
    try {
      const { up: ensureUserLinkedinId } = require('./scripts/migrations/ensureUserLinkedinId');
      await ensureUserLinkedinId();
    } catch (err) {
      console.warn('⚠️  Users.linkedinId column ensure skipped:', err.message);
    }

    // Create SupportTickets table on boot (help center chat + ticket form).
    // Idempotent CREATE TABLE IF NOT EXISTS + enum guards, safe to re-run.
    try {
      const { up: addSupportTicketsTable } = require('./scripts/migrations/addSupportTicketsTable');
      await addSupportTicketsTable();
    } catch (err) {
      console.warn('⚠️  SupportTickets table ensure skipped:', err.message);
    }

    // Additive column for admin↔user reply threads on existing tickets.
    // Only relevant if the table pre-existed the initial migration.
    try {
      const { up: addSupportTicketReplies } = require('./scripts/migrations/addSupportTicketReplies');
      await addSupportTicketReplies();
    } catch (err) {
      console.warn('⚠️  SupportTickets.replies column ensure skipped:', err.message);
    }

    // Guest LinkedIn Profile Analyzer flow — creates GuestAIUsages,
    // GuestAnalysisCaches, GuestLeads and AnalyticsEvents. Idempotent
    // CREATE TABLE IF NOT EXISTS on every boot; needed because prod skips
    // sequelize.sync and these are brand-new tables.
    try {
      const { up: addGuestAnalyzerTables } = require('./scripts/migrations/addGuestAnalyzerTables');
      await addGuestAnalyzerTables();
    } catch (err) {
      console.warn('⚠️  Guest analyzer tables ensure skipped:', err.message);
    }

    // What the coach knows about a candidate (/api/career-context). The
    // model shipped without its table, so every read and write 500'd.
    try {
      const { up: addCareerContextsTable } = require('./scripts/migrations/addCareerContextsTable');
      await addCareerContextsTable();
    } catch (err) {
      console.warn('⚠️  CareerContexts table ensure skipped:', err.message);
    }

    // Interview prep research cache (shared per company + role).
    try {
      const { up: ensureInterviewPrepsTable } = require('./scripts/migrations/ensureInterviewPrepsTable');
      await ensureInterviewPrepsTable();
    } catch (err) {
      console.warn('⚠️  InterviewPreps table ensure skipped:', err.message);
    }

    // Interview stories (per-user prepared answers).
    try {
      const { up: ensureInterviewStoriesTable } = require('./scripts/migrations/ensureInterviewStoriesTable');
      await ensureInterviewStoriesTable();
    } catch (err) {
      console.warn('⚠️  InterviewStories table ensure skipped:', err.message);
    }

    // Per-user interview prep history.
    try {
      const { up: ensureUserInterviewPrepsTable } = require('./scripts/migrations/ensureUserInterviewPrepsTable');
      await ensureUserInterviewPrepsTable();
    } catch (err) {
      console.warn('⚠️  UserInterviewPreps table ensure skipped:', err.message);
    }

    // Interview practice sessions (text notes only, never audio).
    try {
      const { up: ensureInterviewPracticeSessionsTable } = require('./scripts/migrations/ensureInterviewPracticeSessionsTable');
      await ensureInterviewPracticeSessionsTable();
    } catch (err) {
      console.warn('⚠️  InterviewPracticeSessions table ensure skipped:', err.message);
    }

    // Interview code practice attempts (the typed code and its review).
    try {
      const { up: ensureInterviewCodeAttemptsTable } = require('./scripts/migrations/ensureInterviewCodeAttemptsTable');
      await ensureInterviewCodeAttemptsTable();
    } catch (err) {
      console.warn('⚠️  InterviewCodeAttempts table ensure skipped:', err.message);
    }

    // "Did you apply?" follow-up columns on ExternalApplications.
    try {
      const { up: ensureExternalApplicationFollowUp } = require('./scripts/migrations/ensureExternalApplicationFollowUp');
      await ensureExternalApplicationFollowUp();
    } catch (err) {
      console.warn('⚠️  ExternalApplications follow-up columns ensure skipped:', err.message);
    }

    // Answer memory columns on CareerContexts (answerFacts, answerStories).
    try {
      const { up: ensureCareerContextAnswerMemory } = require('./scripts/migrations/ensureCareerContextAnswerMemory');
      await ensureCareerContextAnswerMemory();
    } catch (err) {
      console.warn('⚠️  CareerContexts answer memory columns ensure skipped:', err.message);
    }

    // Learned answers column on CareerContexts.
    try {
      const { up: ensureCareerContextLearnedAnswers } = require('./scripts/migrations/ensureCareerContextLearnedAnswers');
      await ensureCareerContextLearnedAnswers();
    } catch (err) {
      console.warn('⚠️  CareerContexts learnedAnswers column ensure skipped:', err.message);
    }

    // Add ATSBoards.isStartup and derive it from board provenance (seed list =
    // known companies → false; discovered greenhouse/lever/ashby boards →
    // true). This powers the accurate "Startups" job filter. AWAITED (not
    // backgrounded) and placed BEFORE the seed/discovery board steps below,
    // because the ATSBoard model now declares an isStartup field — every
    // ATSBoard query (incl. those board steps) would error if the column did
    // not yet exist. The ALTER is catalog-only (constant DEFAULT → no rewrite)
    // and the backfill touches a few hundred rows, so awaiting is cheap.
    try {
      const { up: ensureStartupBoardFlag } = require('./scripts/migrations/ensureStartupBoardFlag');
      await ensureStartupBoardFlag();
    } catch (err) {
      console.warn('⚠️  ATSBoards.isStartup flag ensure skipped:', err.message);
    }

    // Add ATSBoards.consecutiveFailures + lastSuccessfulSyncAt so syncBoard can
    // expire "ghost" jobs from boards that have gone dead (renamed / 404). The
    // sync path reads these columns, so this must be AWAITED before any board
    // sync runs. Catalog-only column adds → cheap.
    try {
      const { up: addBoardFailureTracking } = require('./scripts/migrations/addBoardFailureTracking');
      await addBoardFailureTracking();
    } catch (err) {
      console.warn('⚠️  ATSBoards failure-tracking ensure skipped:', err.message);
    }

    // Link ExternalApplications → ExternalJobs (externalJobId FK) so the
    // "Applied" badge can match click-tracked applications exactly. The
    // record-on-click endpoint reads this column, so await it before the app
    // serves traffic. Nullable column add → cheap.
    try {
      const { up: addExternalApplicationJobLink } = require('./scripts/migrations/addExternalApplicationJobLink');
      await addExternalApplicationJobLink();
    } catch (err) {
      console.warn('⚠️  ExternalApplications job-link ensure skipped:', err.message);
    }

    // BlockedCompanies — the manual moderation lever for scam/low-quality job
    // postings (no automated scam detection exists). syncBoard checks this
    // table before ingesting, so it must be awaited before any board sync runs.
    try {
      const { up: addBlockedCompaniesTable } = require('./scripts/migrations/addBlockedCompaniesTable');
      await addBlockedCompaniesTable();
    } catch (err) {
      console.warn('⚠️  BlockedCompanies table ensure skipped:', err.message);
    }

    // Ensure the ExternalJobs performance schema (HNSW vector index, recency
    // composite index, searchTsv + GIN, skills/filter/trigram indexes) exists.
    // These were previously only created by manual migration scripts run on
    // the Render shell — which this git-push deploy flow never runs — so a
    // grown corpus without the HNSW index made "recommended" page-1 requests
    // fall back to a ~1.5s sequential cosine scan. Every statement is
    // IF NOT EXISTS (idempotent / additive), so this is a cheap no-op once the
    // objects exist. Run in the BACKGROUND (not awaited): a first-time index
    // build must never delay server readiness, and a failure must never block
    // boot.
    // Gate: in development the block further down DROPS "searchTsvAB" so that
    // sequelize.sync({ alter: true }) can touch the columns it depends on, then
    // recreates it. Because this guard runs in the background it used to race
    // that sequence — it recreated searchTsvAB between the drop and the sync,
    // so sync hit "cannot alter type of a column used by a generated column"
    // and the server refused to boot entirely. Waiting on the gate keeps the
    // background behaviour in production (where sync never runs, so the gate is
    // already resolved) while making dev boots deterministic.
    let releaseSchemaSyncGate;
    const schemaSyncGate = new Promise((resolve) => { releaseSchemaSyncGate = resolve; });

    (async () => {
      try {
        await schemaSyncGate;
        const { up: ensureExternalJobPerfSchema } = require('./scripts/migrations/ensureExternalJobPerfSchema');
        await ensureExternalJobPerfSchema();
      } catch (err) {
        console.warn('⚠️  ExternalJobs performance schema ensure skipped:', err.message);
      }
    })();

    // Ensure the canonical free ATS boards (greenhouse/lever/ashby/remoteok/
    // wwr/hn_hiring) from config/seedBoards.js exist. ATS boards used to be
    // inserted only by the manual scripts/seedATSBoards.js, which this
    // git-push deploy flow never runs — so adding boards to the seed list had
    // no effect on prod. This idempotent findOrCreate upsert lands new boards
    // on a plain deploy; the sync cron then ingests their jobs. Run in the
    // BACKGROUND (not awaited) so it never delays readiness or blocks boot.
    (async () => {
      try {
        // The 'workday' value must exist in the database enums before any workday board is created.
        const { up: ensureWorkdayPlatform } = require('./scripts/migrations/ensureWorkdayPlatform');
        await ensureWorkdayPlatform();
        const { up: ensureSeedBoards } = require('./scripts/migrations/ensureSeedBoards');
        await ensureSeedBoards();
        // The waiting room for imported boards (services/boardImport.js). The cron worker also ensures it.
        const { up: ensureBoardCandidatesTable } = require('./scripts/migrations/ensureBoardCandidatesTable');
        await ensureBoardCandidatesTable();
      } catch (err) {
        console.warn('⚠️  Seed ATS boards ensure skipped:', err.message);
      }
    })();

    // One-time scrub of SEARCH/LIST-page URLs (e.g. JSearch's Google Jobs
    // sourceUrl) off existing job rows so clicking a job never lands the user on
    // a generic job list. Idempotent; background (not awaited) so it never
    // blocks boot. New rows are already clean via sanitizeExternalUrl at ingest.
    (async () => {
      try {
        const { up: cleanupListPageJobUrls } = require('./scripts/migrations/cleanupListPageJobUrls');
        await cleanupListPageJobUrls();
      } catch (err) {
        console.warn('⚠️  Job apply-URL cleanup skipped:', err.message);
      }
    })();

    // One-time bootstrap of startup ATS boards from the YC directory. GATED so
    // it only crawls when we still have few company boards (runs ~once after
    // this ships, then no-ops on every later boot); ongoing refresh is the
    // weekly cron. Heavy outbound HTTP crawl → run in the BACKGROUND, capped
    // and low-concurrency, so it never delays readiness or blocks boot.
    (async () => {
      try {
        const { up: ensureStartupBoards } = require('./scripts/migrations/ensureStartupBoards');
        await ensureStartupBoards();
      } catch (err) {
        console.warn('⚠️  Startup boards bootstrap skipped:', err.message);
      }
    })();

    // Sync models (in development only). In production we want explicit
    // migrations — silent ALTER TABLE on boot can drop or rename columns
    // unexpectedly and is unsafe on shared instances. This guard is
    // defensive: even if someone wraps sync() elsewhere, NODE_ENV=production
    // refuses to run alter mode.
    if (isProduction) {
      console.log('✓ Skipping sequelize.sync (production — use migrations)');
      releaseSchemaSyncGate();
    } else if (process.env.NODE_ENV === 'development') {
      // "ExternalJobs"."searchTsvAB" is a STORED generated column depending on
      // title/company/department. Sequelize's sync({ alter: true }) blindly
      // emits ALTER COLUMN ... TYPE statements even when they are no-ops, and
      // Postgres refuses to alter columns referenced by generated columns.
      // Drop it (and the now-retired searchTsv, if a stale copy lingers) before
      // sync, then recreate searchTsvAB after. searchTsv is NOT recreated — it
      // was retired (description-bearing, read by nobody; see
      // ensureExternalJobPerfSchema.js "drop dead searchTsv index + column").
      let hadSearchCols = false;
      try {
        const [rows] = await sequelize.query(
          `SELECT 1 FROM information_schema.columns
           WHERE table_name = 'ExternalJobs'
             AND column_name IN ('searchTsv', 'searchTsvAB') LIMIT 1;`
        );
        hadSearchCols = rows.length > 0;
        if (hadSearchCols) {
          await sequelize.query(`ALTER TABLE "ExternalJobs" DROP COLUMN IF EXISTS "searchTsv";`);
          await sequelize.query(`ALTER TABLE "ExternalJobs" DROP COLUMN IF EXISTS "searchTsvAB";`);
        }
      } catch (e) {
        console.warn('[startup] Could not pre-drop search tsvector columns:', e.message);
      }

      await sequelize.sync({ alter: true });
      console.log('✓ Database models synchronized');

      // Backfill: treat all pre-existing users (no pending verification token)
      // as already verified so we don't lock them out when the new
      // emailVerified column rolls out.
      try {
        const [, meta] = await sequelize.query(`
          UPDATE "Users"
          SET "emailVerified" = true, "emailVerifiedAt" = COALESCE("emailVerifiedAt", NOW())
          WHERE "emailVerified" = false AND "emailVerificationToken" IS NULL;
        `);
        if (meta?.rowCount) {
          console.log(`✓ Backfilled emailVerified=true for ${meta.rowCount} existing user(s)`);
        }
      } catch (e) {
        console.warn('[startup] emailVerified backfill skipped:', e.message);
      }

      if (hadSearchCols) {
        try {
          await sequelize.query(`
            ALTER TABLE "ExternalJobs"
            ADD COLUMN IF NOT EXISTS "searchTsvAB" tsvector
            GENERATED ALWAYS AS (
              setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
              setweight(to_tsvector('english', coalesce(company, '')), 'B') ||
              setweight(to_tsvector('english', coalesce(department, '')), 'B')
            ) STORED;
          `);
          await sequelize.query(`
            CREATE INDEX IF NOT EXISTS "external_jobs_search_tsv_ab_gin"
            ON "ExternalJobs" USING gin ("searchTsvAB");
          `);
        } catch (e) {
          console.warn('[startup] Could not recreate searchTsvAB:', e.message);
        }
      }
      releaseSchemaSyncGate();
    }
    // Neither branch ran (e.g. NODE_ENV set to something else): nothing will
    // touch the generated column, so let the perf-schema guard proceed.
    releaseSchemaSyncGate();

    // Startup recovery — any application left in 'preparing' from a previous
    // crash or unclean shutdown will never exit that state on its own.
    // Reset them to needs_attention so users can see and retry them.
    try {
      const { ApplyPilotApplication } = require('./models');
      const [stuckCount] = await ApplyPilotApplication.update(
        {
          status: 'needs_attention',
          errorMessage: 'Server restarted during preparation. Click "Retry" to re-prepare.',
        },
        { where: { status: 'preparing' } }
      );
      if (stuckCount > 0) {
        console.log(`[startup] Reset ${stuckCount} stuck 'preparing' application(s) → needs_attention`);
      }
    } catch (recoveryErr) {
      console.warn('[startup] Preparing-app recovery failed (non-blocking):', recoveryErr.message);
    }

    // BLOCKING migration — must complete before we accept a single request.
    // Every /external-jobs query filters and sorts on "effectivePostedAt", so
    // serving traffic before this lands means either 500s (column missing) or
    // an empty jobs page (column not yet backfilled). Deliberately NOT wrapped
    // in try/catch: on failure we want the throw to reach the handler below,
    // exit non-zero, and let the platform keep the PREVIOUS release serving.
    // A failed deploy is a much better outcome than a deployed empty feed.
    // Idempotent and self-resuming, so a retried deploy picks up where it left
    // off; steady-state boots are a single cheap no-op check.
    {
      const { up: ensureEffectivePostedAt } = require('./scripts/migrations/ensureEffectivePostedAt');
      await ensureEffectivePostedAt();
    }

    // Also blocking: the apply-tracking state machine. The routes below write
    // status='clicked' and read the confirmedBy/normalizedJobUrl columns, so
    // serving before this lands would throw on every Apply click and on the
    // applied-badge lookup. Additive and idempotent — no existing row changes
    // status — so a retried deploy is safe.
    {
      const { up: ensureApplyTrackingStates } = require('./scripts/migrations/ensureApplyTrackingStates');
      await ensureApplyTrackingStates();
    }

    // Also blocking: ExternalJobs."descriptionStructured" is in the model, so
    // the job detail route (and any query loading every attribute) names it.
    // A catalog check once it exists.
    {
      const { up: ensureDescriptionStructured } = require('./scripts/migrations/ensureDescriptionStructured');
      await ensureDescriptionStructured();
    }

    // Start server
    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log(`✓ Server running on 0.0.0.0:${PORT}`);
      console.log(`✓ Environment: ${process.env.NODE_ENV || 'development'}`);
      try { require('./services/interviewLibrary').startLibraryScheduler(); } catch (e) { console.warn('interview library scheduler not started:', e.message); }
      // Operational banner — makes it obvious in logs which surfaces are
      // live for the current deployment, especially after a flag flip.
      console.log('✓ Feature flags:'
        + ` recruiterSurface=${featureFlags.recruiterSurface}`
        + ` feed=${featureFlags.feed}`
        + ` recruiterAgentArena=${featureFlags.recruiterAgentArena}`
        + ` claudeConnector=${featureFlags.claudeConnector}`);
      console.log(`✓ DB SSL: ${process.env.DB_SSL === 'true' || (isProduction && process.env.DB_SSL !== 'false') ? 'enabled' : 'disabled'}${process.env.DATABASE_URL ? ' (via DATABASE_URL)' : ''}`);

      // Heap ceiling + pressure trail.
      //
      // This process has been dying with "FATAL ERROR: Ineffective
      // mark-compacts near heap limit" (SIGABRT, surfaced by Render as
      // "Exited with status 134"). That line tells us we hit the ceiling but
      // nothing about what the ceiling IS on this container, or how close
      // ordinary traffic runs to it — so every diagnosis was inference.
      //
      // Log the limit once at boot, then warn when sustained usage crosses
      // 75%. The next crash then arrives with a trail leading up to it, which
      // is the difference between "the heap grew" and knowing which traffic
      // pattern grew it. Cheap: one getHeapStatistics() per 30s, and it stays
      // silent until there's genuinely something to report.
      const heapLimitMb = Math.round(v8.getHeapStatistics().heap_size_limit / 1024 / 1024);
      console.log(`✓ V8 heap limit: ${heapLimitMb}MB`);
      const heapWatch = setInterval(() => {
        const { used_heap_size: used, heap_size_limit: limit } = v8.getHeapStatistics();
        if (used / limit < 0.75) return;
        const mb = (bytes) => Math.round(bytes / 1024 / 1024);
        console.warn(
          `[heap] ${mb(used)}MB / ${mb(limit)}MB (${Math.round((used / limit) * 100)}%) `
          + `rss=${mb(process.memoryUsage().rss)}MB`
        );
      }, 30_000);
      // Never let this keep the event loop alive during shutdown.
      heapWatch.unref();

      // Initialize phone screening scheduler only when explicitly enabled.
      // This avoids noisy DB errors in environments where screening tables
      // have not been migrated yet.
      if (process.env.ENABLE_PHONE_SCREENING_SCHEDULER === 'true') {
        callSchedulerService.initializeScheduler();
      } else {
        console.log('[PhoneScheduler] Disabled. Set ENABLE_PHONE_SCREENING_SCHEDULER=true to enable.');
      }

      // Cron jobs — by default the dedicated `cronWorker` process owns these.
      // For local/dev convenience, set RUN_CRON_INLINE=true to embed them in
      // the API process. In production, run `npm run cron` as a separate
      // process so multi-instance API deploys don't duplicate scheduled work.
      if (process.env.RUN_CRON_INLINE === 'true') {
        const { startCron } = require('./workers/cronWorker');
        startCron({ inline: true });
      } else {
        console.log('[Cron] Inline cron disabled. Run `npm run cron` as a separate process.');
      }

      // Corpus-hygiene sweeps (embed/skill backfill, ghost scan, prune,
      // compaction, dedupe, board cap, board refresh). By default the
      // dedicated cronWorker process owns these (see workers/sweepWorker.js) —
      // running them inline here too, on the same dyno that serves requests,
      // is what caused overlapping sweeps to deadlock each other on
      // "ExternalJobs" and pile up enough concurrent memory pressure to crash
      // the process with "JavaScript heap out of memory". Set
      // RUN_SWEEPS_INLINE=true only for local/dev convenience when you're not
      // running `npm run cron` separately.
      if (process.env.RUN_SWEEPS_INLINE === 'true') {
        const { startSweeps } = require('./workers/sweepWorker');
        startSweeps();
      } else {
        console.log('[Sweeps] Inline sweeps disabled. Run `npm run cron` as a separate process.');
      }

      // ApplyPilot submit worker — consumes approved applications from
      // the pg-boss queue and POSTs them to the right ATS. Runs in-
      // process for dev; production should spin it up standalone via
      // `npm run worker` so the API server isn't blocking on browser
      // automation / heavy PDF rendering. Hybrid pivot: gated behind
      // APPLYPILOT_AUTOSUBMIT — off by default. Prep worker still
      // mounts because we need it to generate tailored materials.
      if (process.env.APPLYPILOT_WORKER_INLINE !== 'false') {
        const featureFlags = require('./config/featureFlags');
        // The sender runs Chrome. Inside the API it exhausted memory and
        // took production down (2026-11-23), so it runs as its own
        // process (profileai-cron-worker) and only mounts here when
        // APPLYPILOT_SUBMIT_INLINE=true is set on purpose (local dev).
        if (featureFlags.applyPilotAutoSubmit && process.env.APPLYPILOT_SUBMIT_INLINE === 'true') {
          const { mountSubmitWorker } = require('./workers/submitWorker');
          mountSubmitWorker().catch((err) => {
            console.error('[submitWorker] mount failed:', err?.message || err);
          });
        } else {
          console.log('[submitWorker] not running in the API (runs in profileai-cron-worker)');
        }
        // Cheap DB sweep, safe in the API: sends left in "submitting" by a
        // crash become "outcome unknown" instead of hanging forever.
        try {
          const { recoverStuckSends } = require('./workers/submitWorker');
          recoverStuckSends().catch((err) => console.warn('[submitWorker] stuck-send sweep failed:', err?.message || err));
        } catch (err) { console.warn('[submitWorker] sweep unavailable:', err?.message || err); }

        // ApplyPilot prep worker — consumes pending applications, runs
        // AI tailoring with retry/backoff. In hybrid mode prep stops at
        // 'prepared' and the candidate submits manually.
        const { mountPrepWorker } = require('./workers/prepWorker');
        mountPrepWorker()
          .then(async () => {
            // Re-enqueue orphaned 'pending' applications. A row lands in
            // 'pending' the moment the scout creates it; the scout then
            // enqueues a prep job. If that enqueue ever no-ops (e.g. the
            // queue couldn't boot on a previous deploy, or the process
            // crashed between create and enqueue), the row is stranded:
            // the scout de-dupes against already-surfaced jobs so it will
            // never re-enqueue it, and no worker is holding a job for it.
            // On every boot we re-enqueue all 'pending' rows. enqueuePrep
            // is idempotent (singletonKey prep:<appId>), so rows that
            // already have a live queue job are not double-processed.
            try {
              const { ApplyPilotApplication } = require('./models');
              const service = require('./services/applyPilotService');
              // Only for users whose ApplyPilot is running: prep spends AI
              // (resume, cover letter, answers), and a paused or switched-off
              // ApplyPilot must not spend anything on a deploy.
              const { ApplyPilotConfig } = require('./models');
              const running = await ApplyPilotConfig.findAll({ where: { state: 'running' }, attributes: ['userId'] });
              const runningIds = running.map((c) => c.userId);
              const stranded = runningIds.length
                ? await ApplyPilotApplication.findAll({
                  where: { status: 'pending', userId: runningIds },
                  attributes: ['id'],
                })
                : [];
              if (stranded.length) {
                await Promise.all(
                  stranded.map((a) => service.enqueuePrep(a.id, { autoSubmitOnReady: false })),
                );
                console.log(`[startup] Re-enqueued ${stranded.length} stranded 'pending' application(s) for prep`);
              }
            } catch (reErr) {
              console.warn('[startup] pending re-enqueue failed (non-blocking):', reErr.message);
            }
          })
          .catch((err) => {
            console.error('[prepWorker] mount failed:', err?.message || err);
          });
      }
    });

    // Graceful shutdown: stop accepting new connections, drain in-flight
    // requests, close DB, then exit. Forced-exit after a hard timeout in
    // case something hangs (e.g. open keep-alives).
    let shuttingDown = false;
    const shutdown = async (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`\n[shutdown] Received ${signal}, draining...`);

      const forceExit = setTimeout(() => {
        console.error('[shutdown] Force exit after 15s timeout.');
        process.exit(1);
      }, 15_000);
      // Don't let the timeout keep the loop alive.
      forceExit.unref();

      server.close(async (err) => {
        if (err) console.error('[shutdown] server.close error:', err.message);
        try {
          await sequelize.close();
          console.log('[shutdown] DB closed.');
        } catch (e) {
          console.error('[shutdown] DB close error:', e.message);
        }
        console.log('[shutdown] Bye.');
        process.exit(0);
      });
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('uncaughtException', (err) => {
      console.error('[uncaughtException]', err);
      shutdown('uncaughtException');
    });
    process.on('unhandledRejection', (reason) => {
      console.error('[unhandledRejection]', reason);
      // Don't crash on unhandled rejections — log and continue.
    });
  } catch (error) {
    console.error('✗ Unable to start server:', error);
    process.exit(1);
  }
};

startServer();

module.exports = app;
