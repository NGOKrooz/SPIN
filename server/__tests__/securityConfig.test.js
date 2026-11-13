const fs = require('fs');
const path = require('path');
const request = require('supertest');

const { createApp } = require('../app');
const { getAllowedOrigins } = require('../config/cors');
const { createLocalBackup, initializeScheduler } = require('../services/scheduler');

// Phase 1 production hardening: CORS origins by environment, the
// Content-Security-Policy, the temporary proxy diagnostic and the legacy
// cross-hospital backup staying off.
describe('production security configuration', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.CORS_ALLOWED_ORIGINS;
    delete process.env.CORS_ORIGIN;
    delete process.env.FRONTEND_URL;
    delete process.env.CLIENT_URL;
    delete process.env.PROXY_DIAGNOSTICS;
    delete process.env.PLATFORM_BACKUP_ENABLED;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const preflight = (app, origin) => request(app)
    .options('/api/units')
    .set('Origin', origin)
    .set('Access-Control-Request-Method', 'POST')
    .set('Access-Control-Request-Headers', 'content-type,x-csrf-token');

  describe('CORS', () => {
    it('never allows localhost origins in production', async () => {
      process.env.NODE_ENV = 'production';
      const origins = getAllowedOrigins();
      expect(origins.filter((o) => /localhost|127\.0\.0\.1/.test(o))).toEqual([]);

      for (const origin of ['http://localhost:3000', 'http://127.0.0.1:5000']) {
        const res = await preflight(createApp({ serveClient: false }), origin);
        expect([origin, res.status]).toEqual([origin, 403]);
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
      }
    });

    it('still allows the production frontend and configured origins in production', async () => {
      process.env.NODE_ENV = 'production';
      process.env.CORS_ORIGIN = 'spin-app.onrender.com';

      const configured = await preflight(createApp({ serveClient: false }), 'https://spin-app.onrender.com');
      expect(configured.status).toBe(204);
      expect(configured.headers['access-control-allow-origin']).toBe('https://spin-app.onrender.com');
      expect(getAllowedOrigins()).toContain('https://spin-j3qw.onrender.com');
    });

    it('allows the local development servers outside production', () => {
      process.env.NODE_ENV = 'development';
      expect(getAllowedOrigins()).toEqual(expect.arrayContaining(['http://localhost:3000', 'http://127.0.0.1:5000']));
    });
  });

  describe('Content-Security-Policy', () => {
    it('is sent on every response and only allows same-origin scripts', async () => {
      const res = await request(createApp({ serveClient: false })).get('/api/health');
      const csp = res.headers['content-security-policy'];

      expect(res.status).toBe(200);
      expect(csp).toMatch(/default-src 'self'/);
      expect(csp).toMatch(/script-src 'self'(;|$)/);
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
      expect(csp).toMatch(/connect-src 'self'/);
      expect(csp).toMatch(/object-src 'none'/);
      expect(csp).toMatch(/frame-ancestors 'none'/);
      expect(res.headers['x-frame-options']).toBe('DENY');
    });

    it('is matched by a client build config that inlines no scripts', () => {
      // react-scripts only inlines a separate "runtime-*" chunk; its webpack config
      // must not create one, or the inlined script would be blocked by script-src.
      const webpackConfig = fs.readFileSync(
        path.join(__dirname, '..', '..', 'client', 'node_modules', 'react-scripts', 'config', 'webpack.config.js'), 'utf8');
      expect(webpackConfig).not.toMatch(/runtimeChunk/);
    });
  });

  describe('proxy diagnostic', () => {
    it('logs only the number of X-Forwarded-For entries, never the addresses', async () => {
      process.env.PROXY_DIAGNOSTICS = 'true';
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const chain = '192.0.2.201, 198.51.100.202, 203.0.113.203';
        await request(createApp({ serveClient: false })).get('/api/health').set('X-Forwarded-For', chain);

        const lines = log.mock.calls.map((args) => args.join(' '));
        expect(lines.some((l) => /\[proxy-diag\] X-Forwarded-For entries on this request: 3;/.test(l))).toBe(true);
        for (const address of chain.split(', ')) expect(lines.join('\n')).not.toContain(address);
      } finally {
        log.mockRestore();
      }
    });
  });

  describe('legacy cross-hospital backup', () => {
    it('refuses to export data unless explicitly enabled', async () => {
      await expect(createLocalBackup()).rejects.toThrow(/Platform backup is disabled/);
    });

    it('does not schedule anything unless explicitly enabled', () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        expect(initializeScheduler()).toBeNull();
      } finally {
        log.mockRestore();
      }
    });
  });
});
