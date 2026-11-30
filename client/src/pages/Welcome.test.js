import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import Welcome from './Welcome';
import { useAuth } from '../contexts/AuthContext';

jest.mock('../contexts/AuthContext', () => ({ useAuth: jest.fn() }));
jest.mock('../services/api', () => ({ authAPI: { resendVerification: jest.fn() } }));

global.IS_REACT_ACT_ENVIRONMENT = true;

let container;
let root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderWelcome(verificationMode, emailVerified) {
  useAuth.mockReturnValue({
    organization: { name: 'Alpha Teaching Hospital' },
    user: { fullName: 'Ada Owner', email: 'owner@alpha.example', emailVerified },
    session: { verificationMode },
    can: () => true,
  });
  act(() => {
    root.render(<MemoryRouter><Welcome /></MemoryRouter>);
  });
  return container.textContent;
}

describe('welcome page email messaging', () => {
  it('never claims a verification link was sent under staging manual approval', () => {
    const text = renderWelcome('manual_approval', false);
    expect(text).toContain('Welcome to SPIN, Ada');
    expect(text).not.toMatch(/verification link|Verify your email|Resend link/);
  });

  it('still offers verification in email mode for an unverified address', () => {
    expect(renderWelcome('email', false)).toContain('We sent a verification link to owner@alpha.example');
  });

  it('says nothing about verification once the address is verified', () => {
    expect(renderWelcome('email', true)).not.toMatch(/verification link/);
  });
});
