#!/usr/bin/env node
// Build-time safeguard (runs before `react-scripts build`): fails the build when
// REACT_APP_API_URL is missing, not https, or points at localhost/127.0.0.1.
// Reads the same sources CRA uses for a production build, in the same order:
// real environment, then .env.production.local, .env.local, .env.production, .env.
// Set SPIN_ALLOW_LOCAL_API_BUILD=true only to build for local testing against a
// local API.
const fs = require('fs');
const path = require('path');
const { validateApiUrl } = require('../src/config/apiUrlRules');

const root = path.join(__dirname, '..');
const KEY = 'REACT_APP_API_URL';

function readFromEnvFiles() {
  for (const file of ['.env.production.local', '.env.local', '.env.production', '.env']) {
    const full = path.join(root, file);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, 'utf8').split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?REACT_APP_API_URL\s*=\s*(.*)\s*$/.exec(line);
      if (match) return { value: match[1].replace(/^(['"])(.*)\1$/, '$2'), source: file };
    }
  }
  return { value: undefined, source: null };
}

const fromEnv = Object.prototype.hasOwnProperty.call(process.env, KEY);
const { value, source } = fromEnv ? { value: process.env[KEY], source: 'environment' } : readFromEnvFiles();
const allowLoopback = process.env.SPIN_ALLOW_LOCAL_API_BUILD === 'true';

const error = validateApiUrl(value, { isProductionBuild: true, allowLoopback });
if (error) {
  console.error(`\n[verify-api-config] Build stopped: ${error}`);
  console.error(`[verify-api-config] Value source: ${source || 'not set anywhere'}.`);
  console.error('[verify-api-config] Set REACT_APP_API_URL in the deployment environment (see client/env.example).\n');
  process.exit(1);
}
console.log(`[verify-api-config] ${KEY}=${String(value).trim()} (from ${source}${allowLoopback ? ', local API explicitly allowed' : ''})`);
