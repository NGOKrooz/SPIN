import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Layout from './Layout';
import { useAuth } from '../contexts/AuthContext';

jest.mock('../contexts/AuthContext', () => ({
  useAuth: jest.fn(),
  ROLE_LABELS: { owner: 'Owner' },
}));
jest.mock('./HospitalLogo', () => () => null);

const owner = { id: 'u1', fullName: 'Alpha Owner', email: 'owner@alpha.example', isPlatformAdmin: false };
const founder = { id: 'u2', fullName: 'Ada Founder', email: 'founder@spin.example', isPlatformAdmin: true };
const alpha = { id: 'org1', name: 'Alpha General Hospital', shortName: 'Alpha' };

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

function render(auth) {
  useAuth.mockReturnValue({
    organization: alpha,
    role: 'owner',
    memberships: [],
    can: () => true,
    switchOrganization: jest.fn(),
    logout: jest.fn(),
    ...auth,
  });
  act(() => {
    root.render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<Layout />}>
            <Route index element={<p>DASHBOARD</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
  });
  return container;
}

const consoleLinks = (el) => [...el.querySelectorAll('a[href="/platform"]')];

describe('hospital workspace layout', () => {
  it('shows a Platform Superuser working through the platform a banner with a way back', () => {
    const el = render({ user: founder, accessMode: 'platform' });
    const banner = el.querySelector('[data-testid="platform-access-banner"]');
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain('Platform Superuser access');
    expect(banner.textContent).toContain('Alpha General Hospital');
    expect(banner.textContent).toContain('Ada Founder');
    expect(banner.querySelector('a[href="/platform"]').textContent).toBe('Back to platform console');
    expect(el.textContent).toContain('DASHBOARD');
  });

  it('gives a superuser in their own hospital the console entry but no banner', () => {
    const el = render({ user: founder, accessMode: 'membership' });
    expect(el.querySelector('[data-testid="platform-access-banner"]')).toBeNull();
    expect(consoleLinks(el).some((a) => a.textContent.includes('Platform console'))).toBe(true);
  });

  it('shows ordinary hospital users neither the banner nor any console link', () => {
    const el = render({ user: owner, accessMode: 'membership' });
    expect(el.querySelector('[data-testid="platform-access-banner"]')).toBeNull();
    expect(consoleLinks(el)).toHaveLength(0);
    expect(el.textContent).not.toContain('Platform console');
  });
});
