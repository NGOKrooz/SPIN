// Rules for the API base URL (REACT_APP_API_URL). CommonJS so the same rules
// run in the app (services/api.js) and in the build-time check
// (scripts/verify-api-config.js).
//
// - Development: REACT_APP_API_URL if set, otherwise "/api" (CRA dev proxy).
// - Production builds: REACT_APP_API_URL is required, must be a same-origin
//   path ("/api") or an https:// URL, and must never point at a loopback host.

const LOOPBACK_HOSTNAME = /^(localhost|127(?:\.\d{1,3}){3}|::1|\[::1\]|0\.0\.0\.0)$/i;

function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTNAME.test(String(hostname || '').trim());
}

function parseAbsoluteUrl(value) {
  const match = /^([a-z][a-z0-9+.-]*):\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(value);
  return match ? { protocol: match[1].toLowerCase(), hostname: match[2] } : null;
}

// Returns an error message, or null when the value is acceptable.
// allowLoopback: production build deliberately pointed at a local API (local testing only).
function validateApiUrl(value, { isProductionBuild, allowLoopback = false }) {
  const url = String(value || '').trim();
  if (!url) {
    return isProductionBuild
      ? 'REACT_APP_API_URL must be set for production builds: "/api" when the API serves the app, or the full https:// API URL for a separately hosted frontend.'
      : null;
  }
  if (url.startsWith('/')) {
    return url.startsWith('//') ? `REACT_APP_API_URL "${url}" must be a path like "/api" or an absolute URL.` : null;
  }
  const parsed = parseAbsoluteUrl(url);
  if (!parsed || !['http', 'https'].includes(parsed.protocol)) {
    return `REACT_APP_API_URL "${url}" must be a path like "/api" or an http(s) URL.`;
  }
  if (isProductionBuild && isLoopbackHostname(parsed.hostname) && !allowLoopback) {
    return `REACT_APP_API_URL points at ${parsed.hostname}; a production build must not call a local address.`;
  }
  if (isProductionBuild && parsed.protocol !== 'https' && !isLoopbackHostname(parsed.hostname)) {
    return `REACT_APP_API_URL "${url}" must use https in production.`;
  }
  return null;
}

// Resolves the base URL the app should use, or throws with a configuration message.
function resolveApiBaseUrl({ configured, isProductionBuild, pageHostname }) {
  const url = String(configured || '').trim();
  // At runtime a loopback API is only acceptable when the page itself is local
  // (a production build being tested on the developer's machine).
  const error = validateApiUrl(url, { isProductionBuild, allowLoopback: isLoopbackHostname(pageHostname) });
  if (error) throw new Error(`SPIN is misconfigured: ${error}`);
  return (url || '/api').replace(/\/+$/, '');
}

module.exports = {
  isLoopbackHostname,
  validateApiUrl,
  resolveApiBaseUrl,
};
