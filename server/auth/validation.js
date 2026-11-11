const { normalizeEmail, isValidEmail, validatePasswordStrength } = require('./credentials');

const clean = (value, max = 200) => String(value === undefined || value === null ? '' : value).trim().slice(0, max);

// Returns { values, errors } where errors maps field -> message.
function validateRegistration(body = {}) {
  const values = {
    name: clean(body.name, 160),
    shortName: clean(body.shortName, 60),
    country: clean(body.country, 80),
    state: clean(body.state, 80),
    city: clean(body.city, 80),
    contactEmail: normalizeEmail(body.contactEmail),
    adminName: clean(body.adminName, 120),
    adminEmail: normalizeEmail(body.adminEmail),
    contactPhone: clean(body.contactPhone, 40),
    address: clean(body.address, 300),
    institutionType: clean(body.institutionType, 80),
    department: clean(body.department, 120),
  };
  const errors = {};

  if (values.name.length < 3) errors.name = 'Enter the official institution name';
  if (values.shortName.length < 2) errors.shortName = 'Enter a short name for the workspace';
  if (!values.country) errors.country = 'Country is required';
  if (!values.state) errors.state = 'State or region is required';
  if (!values.city) errors.city = 'City is required';
  if (!isValidEmail(values.contactEmail)) errors.contactEmail = 'Enter a valid administrative email';
  if (values.adminName.length < 2) errors.adminName = "Enter the administrator's full name";
  if (!isValidEmail(values.adminEmail)) errors.adminEmail = 'Enter a valid email address';
  if (values.contactPhone && !/^[+()\d\s-]{6,40}$/.test(values.contactPhone)) {
    errors.contactPhone = 'Enter a valid phone number';
  }

  const passwordError = validatePasswordStrength(body.password);
  if (passwordError) errors.password = passwordError;
  else if (body.password !== body.passwordConfirm) errors.passwordConfirm = 'Passwords do not match';

  return { values, errors };
}

function validationResponse(res, errors) {
  return res.status(400).json({
    error: Object.values(errors)[0] || 'Invalid input',
    fieldErrors: errors,
  });
}

module.exports = { clean, validateRegistration, validationResponse };
