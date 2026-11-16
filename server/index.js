// Record the real environment before dotenv adds server/.env values, so the
// database guard can tell a deliberate deployment setting from a file default.
const { snapshotEnvKeys, checkDatabaseTarget } = require('./config/databaseSafety');
const preexistingEnvKeys = snapshotEnvKeys();
require('dotenv').config();

// Pin the process timezone to Lagos before any Date-based logic runs, so
// every startOfDay(new Date())-style day-boundary calculation (rotation
// start/end dates, "is it due today" checks, etc.) matches the interns'
// actual local day instead of whatever timezone the host machine happens
// to default to. Lagos has no DST, so this offset never needs to change.
if (!process.env.TZ) {
  process.env.TZ = 'Africa/Lagos';
}

const { getAllowedOrigins } = require('./config/cors');

// ═══════════════════════════════════════════════════════════
// Production Environment Validation (Critical)
// ═══════════════════════════════════════════════════════════
const requiredEnvVars = ['MONGO_URI'];
const missingEnvVars = requiredEnvVars.filter(varName => !process.env[varName]);

if (missingEnvVars.length > 0) {
  console.error('');
  console.error('═════════════════════════════════════════════════════════');
  console.error('❌ STARTUP ERROR: Missing Required Environment Variables');
  console.error('═════════════════════════════════════════════════════════');
  console.error('');
  console.error('Missing variables:');
  missingEnvVars.forEach(varName => console.error(`  - ${varName}`));
  console.error('');
  console.error('For deployment:');
  console.error('  1. Ensure MONGO_URI is set with MongoDB Atlas connection string');
  console.error('  2. Format: mongodb+srv://<username>:<password>@cluster.mongodb.net/spin?retryWrites=true&w=majority');
  console.error('');
  console.error('═════════════════════════════════════════════════════════');
  console.error('');
  process.exit(1);
}

const { checkAuthConfiguration, registrationMode, verificationMode } = require('./config/authConfig');
const configErrors = checkAuthConfiguration();
if (configErrors.length > 0) {
  console.error('');
  console.error('❌ STARTUP ERROR: Invalid configuration');
  configErrors.forEach((message) => console.error(`  - ${message}`));
  console.error('');
  process.exit(1);
}

if (!process.env.APP_URL) {
  console.warn('⚠️  APP_URL is not set; email links will point at http://localhost:3000.');
}

// Log startup configuration (without credentials)
console.log('');
console.log('🚀 SPIN Server Starting...');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log(`📦 Environment: ${process.env.NODE_ENV || 'development'}`);
console.log(`🔌 Port: ${process.env.PORT || 5000}`);
console.log(`🗄️  Database: ${checkDatabaseTarget(process.env.MONGO_URI, { preexistingKeys: preexistingEnvKeys }).target}`);
console.log(`🔒 Auth: individual accounts, cookie sessions (SameSite=${process.env.COOKIE_SAMESITE || 'lax'})`);
console.log(`✉️  Email: ${require('./auth/mailer').isConfigured() ? 'Configured ✓' : 'Not configured ⚠️'}`);
console.log(`📝 Registration: ${registrationMode() === 'open' ? 'open' : 'invite only'}; ${verificationMode() === 'manual_approval'
  ? `MANUAL APPROVAL by a platform administrator (SPIN_ENVIRONMENT=${process.env.SPIN_ENVIRONMENT}; staging only)`
  : 'email verification required'}`);
console.log(`🔄 Auto-Rotation: ${process.env.AUTO_ROTATION !== 'false' ? 'Enabled' : 'Disabled'}`);
console.log(`🌐 CORS allowed origins: ${getAllowedOrigins().join(', ')}`);
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('');

const { createApp } = require('./app');
const connectDB = require('./config/database');

const PORT = process.env.PORT || 5000;
const app = createApp();

// Note: no data seeding and no migrations run at startup. New hospitals start
// with an empty workspace; existing data is migrated only by the explicit
// scripts in server/scripts/ (see MULTI_TENANCY.md).
async function startServer() {
  try {
    console.log('\n📦 Connecting to MongoDB...');
    await connectDB({ preexistingEnvKeys });

    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log(`🚀 SPIN Server running on port ${PORT}`);
      console.log(`📊 Health check: http://localhost:${PORT}/api/health`);
    });

    server.on('error', (err) => {
      console.error('❌ Server error:', err);
      if (err.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use`);
        process.exit(1);
      }
    });
  } catch (error) {
    console.error('❌ Failed to start server:', error);
    console.error('Error stack:', error.stack);
    process.exit(1);
  }
}

// Handle unhandled promise rejections to prevent crashes
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

// Handle uncaught exceptions to prevent crashes
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
});

startServer();
