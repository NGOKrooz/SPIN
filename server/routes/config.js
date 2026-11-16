// API Configuration endpoint to check feature flags
const express = require('express');
const { registrationMode, verificationMode } = require('../config/authConfig');
const mailer = require('../auth/mailer');

const router = express.Router();

// GET /api/config - Get public configuration
router.get('/', (req, res) => {
  const mode = verificationMode();
  const config = {
    autoRotationEnabled: process.env.AUTO_ROTATION === 'true',
    environment: process.env.NODE_ENV || 'development',
    version: '1.0.0',
    registrationMode: registrationMode(),
    accountVerification: mode,
    emailVerificationRequired: mode === 'email',
    // False only in production without an email provider (staging manual
    // approval): reset and invitation emails cannot be delivered there.
    emailDeliveryAvailable: mailer.isConfigured() || process.env.NODE_ENV !== 'production',
  };

  res.json(config);
});

module.exports = router;
