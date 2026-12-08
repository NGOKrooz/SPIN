import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PublicOnly, RequireAuth, RequirePlatformAdmin } from './RouteGuards';
import { useAuth } from '../../contexts/AuthContext';

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: jest.fn(),
  homePathFor: jest.requireActual('../../contexts/AuthContext').homePathFor,
}));
jest.mock('../../services/api', () => ({ organizationAPI: { uploadLogo: jest.fn() } }));
jest.mock('./VerifyEmailPending', () => () => <p>VERIFY-EMAIL</p>);
jest.mock('./AccountApprovalPending', () => () => <p>APPROVAL-PENDING</p>);

const baseSession = {
  status: 'authenticated',
  user: { email: 'owner@alpha.example', emailVerified: true, isPlatformAdmin: false },
  access: 'ok',
  organization: { id: 'org1', name: 'Alpha' },
  memberships: [],
  can: () => true,
  refresh: jest.fn(),
  switchOrganization: jest.fn(),
  logout: jest.fn(),
};

// Tells React this is a test environment that wraps updates in act().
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

function renderAt(path, auth) {
  useAuth.mockReturnValue({ ...baseSession, ...auth });
  act(() => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<PublicOnly />}>
            <Route path="/login" element={<p>LOGIN</p>} />
          </Route>
          <Route path="/platform" element={<RequirePlatformAdmin><p>PLATFORM</p></RequirePlatformAdmin>} />
          <Route element={<RequireAuth />}>
            <Route path="/" element={<p>WORKSPACE</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
  });
  return container.textContent;
}

describe('workspace guard', () => {
  it('opens the workspace only when the server says access is ok', () => {
    expect(renderAt('/', {})).toBe('WORKSPACE');
  });

  it('shows the approval screen for pending and rejected registrations, even with a verified email', () => {
    expect(renderAt('/', { access: 'pending_approval' })).toBe('APPROVAL-PENDING');
    expect(renderAt('/', { access: 'rejected' })).toBe('APPROVAL-PENDING');
  });

  it('shows the verify-email screen in email mode', () => {
    expect(renderAt('/', { access: 'email_unverified', user: { ...baseSession.user, emailVerified: false } })).toBe('VERIFY-EMAIL');
  });

  it('sends signed-out visitors to sign in', () => {
    expect(renderAt('/', { status: 'anonymous', user: null, access: null })).toBe('LOGIN');
  });

  it('takes a platform administrator with no hospital to the platform console', () => {
    const admin = { ...baseSession.user, isPlatformAdmin: true };
    expect(renderAt('/', { user: admin, organization: null, memberships: [] })).toBe('PLATFORM');
  });

  it('takes a Platform Superuser whose memberships are all closed to the console, not a dead end', () => {
    const admin = { ...baseSession.user, isPlatformAdmin: true };
    const memberships = [{ organizationId: 'org1', name: 'Alpha', role: 'owner' }];
    expect(renderAt('/', { user: admin, organization: null, memberships })).toBe('PLATFORM');
  });

  it('keeps an ordinary user with no hospital on the no-workspace screen', () => {
    const text = renderAt('/', { organization: null, memberships: [] });
    expect(text).toContain('No active workspace');
    expect(text).not.toContain('platform console');
  });

  it('tells staff of a suspended hospital why, and offers only their open workspaces', () => {
    const memberships = [
      { organizationId: 'org1', name: 'Alpha', status: 'suspended' },
      { organizationId: 'org2', name: 'Bravo', status: 'active' },
    ];
    const session = { suspendedOrganization: { name: 'Alpha', reason: 'Unpaid subscription' } };
    const text = renderAt('/', { organization: null, memberships, session });
    expect(text).toContain('Workspace suspended');
    expect(text).toContain('Alpha has been suspended by the SPIN platform team');
    expect(text).toContain('Reason given: Unpaid subscription');
    expect(container.querySelectorAll('button')).toHaveLength(2); // Bravo, Sign out
    expect(text).toContain('Bravo');
  });
});

describe('platform console guard', () => {
  it('is open to approved platform administrators without a workspace', () => {
    const admin = { ...baseSession.user, isPlatformAdmin: true };
    expect(renderAt('/platform', { user: admin, organization: null })).toBe('PLATFORM');
  });

  it('is closed to ordinary hospital administrators', () => {
    expect(renderAt('/platform', {})).toBe('WORKSPACE');
  });

  it('is closed to a platform administrator whose own account is pending', () => {
    const admin = { ...baseSession.user, isPlatformAdmin: true };
    expect(renderAt('/platform', { user: admin, access: 'pending_approval' })).toBe('APPROVAL-PENDING');
  });

  it('sends signed-out visitors to sign in', () => {
    expect(renderAt('/platform', { status: 'anonymous', user: null, access: null })).toBe('LOGIN');
  });
});

describe('signed-in visitors to the sign-in page', () => {
  it('send Platform Superusers to the console', () => {
    const admin = { ...baseSession.user, isPlatformAdmin: true };
    expect(renderAt('/login', { user: admin, session: { user: admin, access: 'ok' } })).toBe('PLATFORM');
  });

  it('send hospital users to their workspace', () => {
    expect(renderAt('/login', { session: { user: baseSession.user, access: 'ok' } })).toBe('WORKSPACE');
  });
});
