const { getAllowedOrigins, buildCorsOptions } = require('../config/cors');

describe('cors config', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.CORS_ALLOWED_ORIGINS;
    delete process.env.FRONTEND_URL;
    delete process.env.CLIENT_URL;
    delete process.env.REACT_APP_API_URL;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  // The Railway and Vercel frontends were retired as defaults in 5a72f72
  // ("legacy — safe to remove once confirmed unused"); the Render service is
  // the production frontend. Legacy hosts must now be configured explicitly.
  it('includes the current Render production frontend by default, and not the retired legacy hosts', () => {
    const allowedOrigins = getAllowedOrigins();
    expect(allowedOrigins).toContain('https://spin-j3qw.onrender.com');
    expect(allowedOrigins).not.toContain('https://spin.up.railway.app');
    expect(allowedOrigins).not.toContain('https://spin-interns.vercel.app');
  });

  it('allows a retired legacy host again only when it is configured', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://spin.up.railway.app';
    expect(getAllowedOrigins()).toContain('https://spin.up.railway.app');
  });

  it('allows custom production origins from environment variables', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://example.com, https://admin.example.com';

    const allowedOrigins = getAllowedOrigins();

    expect(allowedOrigins).toContain('https://example.com');
    expect(allowedOrigins).toContain('https://admin.example.com');
  });

  it('accepts a configured origin in the cors callback', () => {
    const options = buildCorsOptions(['https://spin.up.railway.app']);

    options.origin('https://spin.up.railway.app', (error, allowed) => {
      expect(error).toBeNull();
      expect(allowed).toBe(true);
    });
  });
});
