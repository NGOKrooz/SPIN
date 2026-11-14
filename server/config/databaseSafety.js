// Guards against connecting to a non-local MongoDB by accident (for example
// because server/.env holds a production connection string and someone runs
// the server or a script locally).
//
// Local databases (127.0.0.1 / localhost / ::1) are always allowed. Any other
// database requires SPIN_ALLOW_REMOTE_DATABASE=true set in the real process
// environment (deployment dashboard or the operator's shell). A value that only
// comes from a .env file does not count, so the default local setup fails safe.
// Messages never include the connection string or credentials.

const CONFIRM_KEY = 'SPIN_ALLOW_REMOTE_DATABASE';
const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|::1|\[::1\])$/i;

// Hosts only; credentials, database name and options are discarded.
function describeMongoUri(uri) {
  const match = /^(mongodb(?:\+srv)?):\/\/(?:[^@/]*@)?([^/?]+)/i.exec(String(uri || '').trim());
  if (!match) return { valid: false, scheme: null, hosts: [], isLocal: false };
  const scheme = match[1].toLowerCase();
  const hosts = match[2].split(',').map((h) => h.replace(/:\d+$/, '').trim().toLowerCase()).filter(Boolean);
  const isLocal = scheme === 'mongodb' && hosts.length > 0 && hosts.every((h) => LOOPBACK_HOST.test(h));
  return { valid: true, scheme, hosts, isLocal };
}

// The database named in the connection string's path ('' when none is given, in
// which case MongoDB would silently use its default "test" database).
function databaseNameFromUri(uri) {
  const match = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?[^/?]+\/([^?]*)/i.exec(String(uri || '').trim());
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]).trim();
  } catch (err) {
    return '';
  }
}

// Snapshot of environment keys before dotenv runs; call first thing in an entry point.
function snapshotEnvKeys() {
  return new Set(Object.keys(process.env));
}

// Returns { allowed, reason, target } without side effects.
// preexistingKeys: keys that were in the real environment before dotenv loaded.
function checkDatabaseTarget(uri, { env = process.env, preexistingKeys = null } = {}) {
  const info = describeMongoUri(uri);
  if (!info.valid) {
    return { allowed: false, reason: 'MONGO_URI is not a valid mongodb:// or mongodb+srv:// connection string.', target: 'invalid' };
  }
  if (info.isLocal) return { allowed: true, reason: 'local database', target: 'local' };

  const confirmed = env[CONFIRM_KEY] === 'true';
  const fromRealEnv = !preexistingKeys || preexistingKeys.has(CONFIRM_KEY);
  if (confirmed && fromRealEnv) return { allowed: true, reason: 'remote database explicitly confirmed', target: 'remote' };

  return {
    allowed: false,
    target: 'remote',
    reason: confirmed
      ? `${CONFIRM_KEY} is set in a .env file. Remote databases must be confirmed in the real environment (deployment dashboard or shell), not a file.`
      : `MONGO_URI points at a remote database (${info.scheme === 'mongodb+srv' ? 'MongoDB Atlas/SRV' : 'non-local host'}). `
        + `Refusing to connect without ${CONFIRM_KEY}=true in the environment. For local development, use a local MongoDB, `
        + 'e.g. MONGO_URI=mongodb://127.0.0.1:27017/spin_dev.',
  };
}

// Throws (message safe to log) when the connection is not allowed.
function assertDatabaseTargetAllowed(uri, options) {
  const result = checkDatabaseTarget(uri, options);
  if (!result.allowed) {
    const err = new Error(result.reason);
    err.code = 'SPIN_DATABASE_TARGET_REFUSED';
    throw err;
  }
  return result;
}

module.exports = {
  CONFIRM_KEY,
  describeMongoUri,
  databaseNameFromUri,
  snapshotEnvKeys,
  checkDatabaseTarget,
  assertDatabaseTargetAllowed,
};
