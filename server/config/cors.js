const productionOrigins = [
  'https://spin-j3qw.onrender.com', // <-- current production frontend
];

// Local development servers. Never allowed in production: with credentialed
// CORS they would let any page served from a staff member's own machine read
// hospital data through their session.
const developmentOrigins = [
  'http://localhost:3000',
  'http://localhost:3002',
  'http://localhost:5000',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3002',
  'http://127.0.0.1:5000',
];

const defaultOrigins = () => (process.env.NODE_ENV === 'production'
  ? productionOrigins
  : [...productionOrigins, ...developmentOrigins]);

// Request headers the frontend sends. X-CSRF-Token carries the session's CSRF
// token on state-changing requests; without it here, cross-origin preflights fail.
const allowedHeaders = ['Origin', 'X-Requested-With', 'Content-Type', 'Accept', 'Authorization', 'X-CSRF-Token', 'X-Organization-Id'];

// Compares origins as scheme://host[:port]: lowercased, no trailing slash
// (some proxies send "http://localhost:5000/"). A bare host from configuration
// (e.g. Render's `property: host`) is treated as https.
const normalizeOrigin = (value) => {
  if (!value) return '';
  let origin = String(value).trim().replace(/\/+$/, '');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(origin)) origin = `https://${origin}`;
  return origin.toLowerCase();
};

const parseAllowedOrigins = (value) => {
  if (!value) return [];
  return value
    .split(',')
    .map((item) => normalizeOrigin(item))
    .filter(Boolean);
};

// The app's own public URL (APP_URL) is always an allowed origin: browsers send
// an Origin header on same-origin POSTs too, so without it sign-in would be
// refused whenever CORS_ORIGIN was not also set.
const appOrigin = () => {
  try {
    return process.env.APP_URL ? new URL(process.env.APP_URL).origin : '';
  } catch (err) {
    return '';
  }
};

const getAllowedOrigins = () => {
  const configuredOrigins = [
    process.env.CORS_ALLOWED_ORIGINS,
    process.env.CORS_ORIGIN,
    process.env.FRONTEND_URL,
    process.env.CLIENT_URL,
    appOrigin(),
  ].flatMap((value) => parseAllowedOrigins(value || ''));
  return Array.from(new Set([...configuredOrigins, ...defaultOrigins().map(normalizeOrigin)]));
};

const buildCorsOptions = (allowedOrigins = getAllowedOrigins()) => {
  const allowed = new Set(allowedOrigins.map(normalizeOrigin));
  return {
    origin: (origin, callback) => {
      if (!origin || allowed.has(normalizeOrigin(origin))) {
        return callback(null, true);
      }

      console.warn(`Blocked CORS origin: ${origin}`);
      return callback(new Error('CORS not allowed'));
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders,
    credentials: true,
    optionsSuccessStatus: 204,
    preflightContinue: false,
  };
};

module.exports = {
  defaultOrigins,
  allowedHeaders,
  normalizeOrigin,
  parseAllowedOrigins,
  getAllowedOrigins,
  buildCorsOptions,
};
