import React from 'react';
import { Stethoscope } from 'lucide-react';

// Centered card layout shared by the sign-in, registration and recovery pages.
export default function AuthShell({ title, subtitle, children, footer, wide = false }) {
  return (
    <div className="min-h-screen app-bg flex flex-col items-center justify-center px-4 py-10">
      <div className="mb-6 flex items-center space-x-2">
        <div className="hospital-gradient rounded-lg p-2">
          <Stethoscope className="h-6 w-6 text-white" />
        </div>
        <span className="text-xl font-bold text-gray-900">SPIN</span>
      </div>
      <div className={`w-full ${wide ? 'max-w-2xl' : 'max-w-md'} rounded-2xl border border-gray-200 bg-white/90 p-6 shadow-sm backdrop-blur sm:p-8`}>
        <h1 className="text-xl font-semibold text-gray-900 sm:text-2xl">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-gray-600">{subtitle}</p>}
        <div className="mt-6">{children}</div>
      </div>
      {footer && <div className="mt-6 text-center text-sm text-gray-600">{footer}</div>}
      <p className="mt-8 text-xs text-gray-400">Smart Physiotherapy Internship Network</p>
    </div>
  );
}

export function FormField({ id, label, error, hint, required, children }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium text-gray-700">
        {label}
        {required && <span className="ml-0.5 text-red-600" aria-hidden="true">*</span>}
      </label>
      {children}
      {hint && !error && <p className="text-xs text-gray-500">{hint}</p>}
      {error && <p id={`${id}-error`} className="text-xs text-red-600" role="alert">{error}</p>}
    </div>
  );
}

export function FormError({ message }) {
  if (!message) return null;
  return (
    <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
      {message}
    </div>
  );
}

export function FormSuccess({ message }) {
  if (!message) return null;
  return (
    <div className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800" role="status">
      {message}
    </div>
  );
}

export const inputClass = (hasError) => `flex h-10 w-full rounded-md border bg-white px-3 py-2 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500 ${hasError ? 'border-red-400' : 'border-gray-300'}`;

export const MIN_PASSWORD_LENGTH = 10;

// Mirrors the server's password rule so users get immediate feedback.
export function passwordProblem(password) {
  if (!password) return 'Password is required';
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters`;
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) return 'Use both letters and numbers';
  return null;
}

export const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || '').trim());
