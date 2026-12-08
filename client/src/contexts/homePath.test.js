import { homePathFor } from './AuthContext';

jest.mock('../services/api', () => ({ authAPI: {}, platformAPI: {}, setCsrfToken: jest.fn() }));

const superuser = { user: { isPlatformAdmin: true }, access: 'ok' };
const owner = { user: { isPlatformAdmin: false }, access: 'ok' };

describe('where sign-in lands', () => {
  it('sends Platform Superusers to the console, even when they belong to a hospital', () => {
    expect(homePathFor(superuser)).toBe('/platform');
    expect(homePathFor(superuser, '/')).toBe('/platform');
  });

  it('keeps hospital users on their workspace', () => {
    expect(homePathFor(owner)).toBe('/');
    expect(homePathFor(owner, '/')).toBe('/');
  });

  it('honours an explicit destination such as an invitation link', () => {
    expect(homePathFor(superuser, '/accept-invite?token=x')).toBe('/accept-invite?token=x');
    expect(homePathFor(owner, '/interns')).toBe('/interns');
  });

  it('does not send a superuser whose own account is not cleared to the console', () => {
    expect(homePathFor({ ...superuser, access: 'pending_approval' })).toBe('/');
  });
});
