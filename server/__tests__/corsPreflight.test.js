const request = require('supertest');

const { createApp } = require('../app');
const { getAllowedOrigins, normalizeOrigin } = require('../config/cors');

// Browsers send a preflight before any cross-origin request carrying the CSRF
// header; these tests exercise that through the real app middleware.
describe('CORS preflight for CSRF-protected requests', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.CORS_ALLOWED_ORIGINS;
    delete process.env.CORS_ORIGIN;
    delete process.env.FRONTEND_URL;
    delete process.env.CLIENT_URL;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const preflight = (app, origin, headers = 'content-type,x-csrf-token') => request(app)
    .options('/api/units')
    .set('Origin', origin)
    .set('Access-Control-Request-Method', 'POST')
    .set('Access-Control-Request-Headers', headers);

  it('allows the X-CSRF-Token header for a permitted local frontend origin', async () => {
    const res = await preflight(createApp({ serveClient: false }), 'http://localhost:3000');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-allow-headers'].toLowerCase().split(',')).toContain('x-csrf-token');
    expect(res.headers['access-control-allow-methods']).toMatch(/POST/);
  });

  it('allows a configured production frontend origin and never answers with a wildcard', async () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://frontend.example.org';
    const res = await preflight(createApp({ serveClient: false }), 'https://frontend.example.org');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://frontend.example.org');
    expect(res.headers['access-control-allow-origin']).not.toBe('*');
    expect(res.headers['access-control-allow-headers'].toLowerCase()).toContain('x-csrf-token');
  });

  it('rejects origins that are not configured', async () => {
    const res = await preflight(createApp({ serveClient: false }), 'https://attacker.example.net');

    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('accepts the trailing-slash Origin sent by the CRA development proxy', async () => {
    const res = await preflight(createApp({ serveClient: false }), 'http://localhost:5000/');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-headers'].toLowerCase()).toContain('x-csrf-token');
  });

  it('reads CORS_ORIGIN (as set by render.yaml) and treats a bare host as https', () => {
    process.env.CORS_ORIGIN = 'spin-app.onrender.com';

    expect(getAllowedOrigins()).toContain('https://spin-app.onrender.com');
    expect(getAllowedOrigins()).not.toContain('http://spin-app.onrender.com');
  });

  it('normalizes origins without widening them', () => {
    expect(normalizeOrigin('HTTPS://Frontend.Example.org/')).toBe('https://frontend.example.org');
    expect(normalizeOrigin('http://localhost:3000')).not.toBe(normalizeOrigin('http://localhost:3001'));
    expect(normalizeOrigin('https://example.org')).not.toBe(normalizeOrigin('http://example.org'));
  });
});
