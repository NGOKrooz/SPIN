const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const { getAllowedOrigins, buildCorsOptions } = require('./config/cors');
const { loadSession, tenantRoute } = require('./auth/middleware');
const { TenantContextError } = require('./tenancy/tenantContext');

// Write permissions for legacy routers whose sub-paths need different rights.
function internWritePermission(req) {
  return /^\/[^/]+\/(reassign|extend|remove-extension|manual-assign)\/?$/.test(req.path)
    ? 'rotations:write'
    : 'interns:write';
}

function rotationWritePermission(req) {
  return /^\/[^/]+\/(accept-movement|reassign-next)\/?$/.test(req.path)
    ? 'movements:confirm'
    : 'rotations:write';
}

function createApp({ serveClient = true } = {}) {
  const app = express();

  // Behind Render/Railway proxies; needed for correct client IPs (rate limiting)
  // and for Secure cookies on HTTPS-terminating proxies.
  app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS) || 1);
  app.disable('x-powered-by');

  const allowedOrigins = getAllowedOrigins();
  const corsOptions = buildCorsOptions(allowedOrigins);
  app.use(cors(corsOptions));
  app.options('*', cors(corsOptions));

  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    if (process.env.NODE_ENV === 'production') {
      res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
    next();
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // Request logging: path only, so query-string tokens never reach the logs.
  if (process.env.NODE_ENV !== 'test') {
    app.use((req, res, next) => {
      console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
      next();
    });
  }

  app.get('/api/health', (req, res) => {
    res.json({
      status: 'OK',
      message: 'SPIN API is running',
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api', loadSession);

  // Identity and workspace management
  app.use('/api/auth', require('./routes/auth'));
  app.use('/api/invitations', require('./routes/invitations'));
  app.use('/api/organizations', require('./routes/organizations'));
  app.use('/api/public', require('./routes/organizations').publicRouter);
  app.use('/api/config', require('./routes/config'));

  // Tenant-owned operational data. Every request is authenticated, CSRF-checked,
  // bound to the caller's active organization membership, permission-checked,
  // and executed inside that organization's tenant scope.
  const activityRouter = require('./routes/activity');
  app.use('/api/interns', tenantRoute(internWritePermission), require('./routes/interns'));
  app.use('/api/patients', tenantRoute('patients:write'), require('./routes/patients'));
  app.use('/api/units', tenantRoute('units:write'), require('./routes/units'));
  app.use('/api/rotations', tenantRoute(rotationWritePermission), require('./routes/rotations'));
  app.use('/api/activity', tenantRoute('activity:clear'), activityRouter);
  app.use('/api/activities', tenantRoute('activity:clear'), activityRouter);
  app.use('/api/settings', tenantRoute('settings:write'), require('./routes/settings').router);
  app.use('/api/dashboard', tenantRoute('data:read'), require('./routes/dashboard'));
  app.use('/api/spun', tenantRoute('data:read'), require('./routes/spun'));

  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  const buildPath = path.join(__dirname, '../client/build');
  if (serveClient && fs.existsSync(buildPath)) {
    app.use(express.static(buildPath, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        }
      },
    }));

    app.get('*', (req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(buildPath, 'index.html'));
    });
  } else {
    app.use('*', (req, res) => {
      res.status(404).json({ error: 'Route not found' });
    });
  }

  // Error handler: details stay in the server log, clients get a generic message.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof TenantContextError) {
      console.error(`[tenancy] ${req.method} ${req.path}: ${err.message}`);
    } else if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Malformed JSON body' });
    } else if (err && err.message === 'CORS not allowed') {
      return res.status(403).json({ error: 'Origin not allowed' });
    } else {
      console.error('GLOBAL ERROR:', err && (err.stack || err));
    }

    if (res.headersSent) return next(err);
    return res.status(500).json({ success: false, error: 'Internal server error' });
  });

  return app;
}

module.exports = { createApp };
