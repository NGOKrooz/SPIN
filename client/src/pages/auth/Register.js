import React, { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../../components/ui/button';
import AuthShell, { FormError, FormField, inputClass, isEmail, passwordProblem } from '../../components/auth/AuthShell';
import { useAuth } from '../../contexts/AuthContext';
import { usePublicConfig, isInviteOnly } from '../../hooks/usePublicConfig';
import { savePendingLogo } from '../../lib/pendingLogo';

const INITIAL = {
  name: '',
  shortName: '',
  institutionType: '',
  department: '',
  country: 'Nigeria',
  state: '',
  city: '',
  address: '',
  contactEmail: '',
  contactPhone: '',
  adminName: '',
  adminEmail: '',
  password: '',
  passwordConfirm: '',
};

const MAX_LOGO_BYTES = 512 * 1024;

function validate(values, logo) {
  const errors = {};
  if (values.name.trim().length < 3) errors.name = 'Enter the official institution name';
  if (values.shortName.trim().length < 2) errors.shortName = 'Enter a short name for the workspace';
  if (!values.country.trim()) errors.country = 'Country is required';
  if (!values.state.trim()) errors.state = 'State or region is required';
  if (!values.city.trim()) errors.city = 'City is required';
  if (!isEmail(values.contactEmail)) errors.contactEmail = 'Enter a valid administrative email';
  if (values.adminName.trim().length < 2) errors.adminName = "Enter the administrator's full name";
  if (!isEmail(values.adminEmail)) errors.adminEmail = 'Enter a valid email address';
  if (values.contactPhone && !/^[+()\d\s-]{6,40}$/.test(values.contactPhone)) errors.contactPhone = 'Enter a valid phone number';
  const pw = passwordProblem(values.password);
  if (pw) errors.password = pw;
  else if (values.password !== values.passwordConfirm) errors.passwordConfirm = 'Passwords do not match';
  if (logo) {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(logo.type)) errors.logo = 'Logo must be a PNG, JPEG or WebP image';
    else if (logo.size > MAX_LOGO_BYTES) errors.logo = 'Logo must be 512 KB or smaller';
  }
  return errors;
}

export default function Register() {
  const { register } = useAuth();
  const { data: config } = usePublicConfig();
  const navigate = useNavigate();
  const [values, setValues] = useState(INITIAL);
  const [logo, setLogo] = useState(null);
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);

  const set = (field) => (event) => setValues((prev) => ({ ...prev, [field]: event.target.value }));

  const handleSubmit = async (event) => {
    event.preventDefault();
    // Guard against double submission (double click / Enter repeat).
    if (inFlight.current) return;
    setFormError('');
    const found = validate(values, logo);
    setErrors(found);
    if (Object.keys(found).length) {
      setFormError('Please correct the highlighted fields.');
      return;
    }

    inFlight.current = true;
    setSubmitting(true);
    try {
      await register(values);
      // The workspace opens after email verification (or, on staging, approval); the logo is uploaded then.
      let logoFailed = false;
      if (logo) {
        try {
          await savePendingLogo(logo, values.adminEmail);
        } catch (err) {
          logoFailed = true;
        }
      }
      navigate('/welcome', { replace: true, state: { logoFailed } });
    } catch (err) {
      setErrors(err.fieldErrors || {});
      setFormError(err.message || 'Registration failed. Please try again.');
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const field = (id, label, opts = {}) => (
    <FormField id={id} label={label} error={errors[id]} required={opts.required} hint={opts.hint}>
      <input
        id={id}
        type={opts.type || 'text'}
        autoComplete={opts.autoComplete}
        className={inputClass(Boolean(errors[id]))}
        value={values[id]}
        onChange={set(id)}
        aria-invalid={Boolean(errors[id])}
        placeholder={opts.placeholder}
      />
    </FormField>
  );

  // The server refuses self-registration in this mode; explain instead of showing the form.
  if (isInviteOnly(config)) {
    return (
      <AuthShell
        title="Registration is by invitation"
        footer={<Link to="/login" className="font-medium text-blue-700 hover:underline">Sign in</Link>}
      >
        <p className="text-sm text-gray-700">
          New SPIN accounts are created through an invitation from a hospital administrator.
          If your hospital already uses SPIN, ask its administrator to invite you.
        </p>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      wide
      title="Register your hospital"
      subtitle="Create a private SPIN workspace for your institution's internship rotations. You will be its first administrator."
      footer={(
        <span>
          Already have an account?{' '}
          <Link to="/login" className="font-medium text-blue-700 hover:underline">Sign in</Link>
        </span>
      )}
    >
      <form onSubmit={handleSubmit} className="space-y-6" noValidate>
        <FormError message={formError} />

        <fieldset className="space-y-4">
          <legend className="text-sm font-semibold uppercase tracking-wide text-gray-500">Institution</legend>
          {field('name', 'Official hospital or institution name', { required: true, placeholder: 'e.g. University of Nigeria Teaching Hospital' })}
          <div className="grid gap-4 sm:grid-cols-2">
            {field('shortName', 'Short name / workspace name', { required: true, placeholder: 'e.g. UNTH Ituku Ozalla' })}
            {field('institutionType', 'Institution type', { placeholder: 'e.g. Teaching hospital' })}
          </div>
          {field('department', 'Department', { placeholder: 'e.g. Physiotherapy Department' })}
          <div className="grid gap-4 sm:grid-cols-3">
            {field('country', 'Country', { required: true, autoComplete: 'country-name' })}
            {field('state', 'State / region', { required: true, autoComplete: 'address-level1' })}
            {field('city', 'City', { required: true, autoComplete: 'address-level2' })}
          </div>
          {field('address', 'Hospital address', { autoComplete: 'street-address' })}
          <div className="grid gap-4 sm:grid-cols-2">
            {field('contactEmail', 'Official administrative email', { required: true, type: 'email' })}
            {field('contactPhone', 'Contact phone', { type: 'tel', autoComplete: 'tel' })}
          </div>
          <FormField id="logo" label="Hospital logo" error={errors.logo} hint="Optional. PNG, JPEG or WebP, up to 512 KB.">
            <input
              id="logo"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="block w-full text-sm text-gray-700 file:mr-3 file:rounded-md file:border-0 file:bg-gray-100 file:px-3 file:py-2 file:text-sm file:font-medium hover:file:bg-gray-200"
              onChange={(e) => setLogo(e.target.files && e.target.files[0] ? e.target.files[0] : null)}
            />
          </FormField>
        </fieldset>

        <fieldset className="space-y-4">
          <legend className="text-sm font-semibold uppercase tracking-wide text-gray-500">Your administrator account</legend>
          <div className="grid gap-4 sm:grid-cols-2">
            {field('adminName', 'Full name', { required: true, autoComplete: 'name' })}
            {field('adminEmail', 'Email address', { required: true, type: 'email', autoComplete: 'email' })}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {field('password', 'Password', { required: true, type: 'password', autoComplete: 'new-password', hint: 'At least 10 characters, with letters and numbers.' })}
            {field('passwordConfirm', 'Confirm password', { required: true, type: 'password', autoComplete: 'new-password' })}
          </div>
        </fieldset>

        <Button type="submit" variant="hospital" className="w-full" disabled={submitting}>
          {submitting ? 'Creating workspace…' : 'Create hospital workspace'}
        </Button>
      </form>
    </AuthShell>
  );
}
