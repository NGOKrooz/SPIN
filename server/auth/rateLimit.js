// Minimal fixed-window rate limiter kept in process memory. Sufficient for a
// single API instance; a multi-instance deployment needs a shared store.

function createRateLimiter({ windowMs, max, keyFn, message }) {
  const hits = new Map();

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  if (timer.unref) timer.unref();

  function middleware(req, res, next) {
    const key = keyFn(req);
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: message || 'Too many requests. Please try again later.' });
    }
    return next();
  }

  middleware.reset = () => hits.clear();
  return middleware;
}

const clientIp = (req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
const bodyEmail = (req) => String((req.body && req.body.email) || '').trim().toLowerCase();

const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.LOGIN_RATE_LIMIT) || 10,
  keyFn: (req) => `login:${clientIp(req)}:${bodyEmail(req)}`,
  message: 'Too many login attempts. Please wait a few minutes and try again.',
});

const sensitiveLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.SENSITIVE_RATE_LIMIT) || 20,
  keyFn: (req) => `sensitive:${clientIp(req)}`,
});

module.exports = {
  createRateLimiter,
  loginLimiter,
  sensitiveLimiter,
};
