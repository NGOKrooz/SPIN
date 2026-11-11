import { isLoopbackHostname, resolveApiBaseUrl, validateApiUrl } from './apiUrlRules';

describe('API base URL rules', () => {
  describe('development', () => {
    it('defaults to the same-origin /api path (CRA proxy)', () => {
      expect(resolveApiBaseUrl({ configured: '', isProductionBuild: false, pageHostname: 'localhost' })).toBe('/api');
    });

    it('allows an explicit local API URL', () => {
      expect(resolveApiBaseUrl({ configured: 'http://localhost:5000/api/', isProductionBuild: false, pageHostname: 'localhost' }))
        .toBe('http://localhost:5000/api');
    });
  });

  describe('production builds', () => {
    it('requires REACT_APP_API_URL to be configured', () => {
      expect(() => resolveApiBaseUrl({ configured: undefined, isProductionBuild: true, pageHostname: 'spin.example.org' }))
        .toThrow(/must be set/);
    });

    it('accepts a same-origin path and an https URL', () => {
      expect(resolveApiBaseUrl({ configured: '/api', isProductionBuild: true, pageHostname: 'spin.example.org' })).toBe('/api');
      expect(resolveApiBaseUrl({ configured: 'https://api.example.org/api', isProductionBuild: true, pageHostname: 'spin.example.org' }))
        .toBe('https://api.example.org/api');
    });

    it.each(['http://localhost:5000/api', 'http://127.0.0.1:5000/api', 'https://localhost/api', 'http://[::1]:5000/api', 'http://0.0.0.0:5000/api'])(
      'never targets a loopback API (%s) from a deployed page',
      (configured) => {
        expect(() => resolveApiBaseUrl({ configured, isProductionBuild: true, pageHostname: 'spin.example.org' }))
          .toThrow(/must not call a local address/);
      }
    );

    it('rejects plain http for a non-local API', () => {
      expect(() => resolveApiBaseUrl({ configured: 'http://api.example.org/api', isProductionBuild: true, pageHostname: 'spin.example.org' }))
        .toThrow(/https/);
    });

    it('rejects protocol-relative and non-http values', () => {
      expect(validateApiUrl('//evil.example/api', { isProductionBuild: true })).toMatch(/path like/);
      expect(validateApiUrl('ftp://api.example.org', { isProductionBuild: true })).toMatch(/http\(s\) URL/);
    });

    it('only allows a local API when the page itself is local (local production-build testing)', () => {
      expect(resolveApiBaseUrl({ configured: 'http://localhost:5000/api', isProductionBuild: true, pageHostname: 'localhost' }))
        .toBe('http://localhost:5000/api');
    });

    it('the build-time check rejects loopback unless explicitly allowed', () => {
      expect(validateApiUrl('http://localhost:5000/api', { isProductionBuild: true })).toMatch(/local address/);
      expect(validateApiUrl('http://localhost:5000/api', { isProductionBuild: true, allowLoopback: true })).toBeNull();
    });
  });

  it('recognises loopback hostnames only', () => {
    ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', '0.0.0.0'].forEach((h) => expect(isLoopbackHostname(h)).toBe(true));
    ['spin.example.org', 'localhost.example.org', '10.0.0.5'].forEach((h) => expect(isLoopbackHostname(h)).toBe(false));
  });
});
