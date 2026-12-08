import axios from 'axios';
import { resolveApiBaseUrl } from '../config/apiUrlRules';

// API base URL comes from REACT_APP_API_URL (see config/apiUrlRules.js and
// client/env.example). Development defaults to "/api" through the CRA proxy;
// production builds must configure it explicitly and never target localhost.
let apiConfigError = null;
const getApiBaseUrl = () => {
  try {
    return resolveApiBaseUrl({
      configured: process.env.REACT_APP_API_URL,
      isProductionBuild: process.env.NODE_ENV === 'production',
      pageHostname: window.location.hostname,
    });
  } catch (err) {
    apiConfigError = err;
    console.error(err.message);
    return null;
  }
};

export const API_BASE_URL = getApiBaseUrl();

const http = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
});

// CSRF token for the current session, held in memory only (never localStorage).
let csrfToken = null;
export const setCsrfToken = (token) => {
  csrfToken = token || null;
};

// The hospital this page is showing. Sent with every request so the server can
// refuse one made after another tab moved the session to a different hospital
// (WORKSPACE_CHANGED), instead of applying it to the wrong hospital.
let workspaceId = null;
export const setWorkspaceId = (id) => {
  workspaceId = id || null;
};

http.interceptors.request.use((config) => {
  // Misconfigured API URL: fail loudly instead of guessing a destination.
  if (apiConfigError) {
    return Promise.reject(new axios.Cancel(apiConfigError.message));
  }
  const method = (config.method || 'get').toLowerCase();
  if (csrfToken && !['get', 'head', 'options'].includes(method)) {
    config.headers['X-CSRF-Token'] = csrfToken;
  }
  if (workspaceId) config.headers['X-Organization-Id'] = workspaceId;
  return config;
});

// Response interceptor
http.interceptors.response.use(
  (response) => response.data,
  (error) => {
    const status = error.response?.status;
    const data = error.response?.data;
    let message = error.message;
    if (data) {
      if (typeof data === 'string') message = data;
      else if (data.error) message = data.error;
      else if (Array.isArray(data.errors)) message = data.errors.map(e => e.msg).join('; ');
      else message = JSON.stringify(data);
    }
    const isSessionCheck = error.config?.url === '/auth/me';
    if (status === 401 && !isSessionCheck) {
      window.dispatchEvent(new CustomEvent('spin:unauthorized'));
    }
    // The workspace moved (another tab) or was suspended: reload the session so
    // the page shows where the account actually is, or the suspension notice.
    if (data?.code === 'WORKSPACE_CHANGED' || data?.code === 'ORGANIZATION_SUSPENDED') {
      window.dispatchEvent(new CustomEvent('spin:workspace-changed', { detail: { code: data.code } }));
    }
    return Promise.reject({
      message,
      status,
      code: data?.code,
      fieldErrors: data?.fieldErrors || null,
    });
  }
);

// Builds an absolute URL for server-relative paths returned by the API (e.g. logos).
export const resolveApiAssetUrl = (url) => {
  if (!url || /^https?:/i.test(url)) return url;
  const base = (API_BASE_URL || '').replace(/\/api\/?$/, '');
  return `${base}${url}`;
};

// Interns API
export const internsAPI = {
  getAll: (params = {}) => {
    console.log('🔗 API: GET /interns with params:', params);
    return http.get('/interns', { params }).then((data) => {
      console.log('🔗 API: GET /interns response:', data);
      return data;
    });
  },
  getById: (id) => http.get(`/interns/${id}`),
  create: (data) => {
    console.log('🔗 API: POST /interns with data:', data);
    return http.post('/interns', data).then((response) => {
      console.log('🔗 API: POST /interns response:', response);
      return response;
    });
  },
  update: (id, data) => http.put(`/interns/${id}`, data),
  delete: (id) => http.delete(`/interns/${id}`),
  reassign: (id, data) => http.post(`/interns/${id}/reassign`, data),
  extend: (id, data) => http.post(`/interns/${id}/extend`, data),
  removeExtension: (id, data) => http.post(`/interns/${id}/remove-extension`, data),
  getSchedule: (id) => http.get(`/interns/${id}/schedule`),
  getRecentActivities: (limit = 20) => http.get('/interns/activities/recent', { params: { limit } }),
};

// Units API
export const unitsAPI = {
  getAll: (params = {}) => http.get('/units', { params }),
  getById: (id) => http.get(`/units/${id}`),
  create: (data) => http.post('/units', data),
  update: (id, data) => http.put(`/units/${id}`, data),
  delete: (id) => http.delete(`/units/${id}`),
  getCompletedInterns: (id) => http.get(`/units/${id}/completed-interns`),
  updateOrder: (order) => http.put('/units/reorder', order),
};

export const patientsAPI = {
  getAll: (params = {}) => http.get('/patients', { params }),
  create: (data) => http.post('/patients', data),
  update: (id, data) => http.put(`/patients/${id}`, data),
  reassign: (id, data) => http.post(`/patients/${id}/reassign`, data),
  delete: (id) => http.delete(`/patients/${id}`),
};

  // Rotations API
export const rotationsAPI = {
  getAll: (params = {}) => http.get('/rotations', { params }),
  getCurrent: () => http.get('/rotations/current'),
  getUpcoming: () => http.get('/rotations/upcoming'),
  create: (data) => http.post('/rotations', data),
  update: (id, data) => http.put(`/rotations/${id}`, data),
  delete: (id) => http.delete(`/rotations/${id}`),
  generate: (startDate) => http.post('/rotations/generate', { start_date: startDate }),
  fixEndDates: () => http.post('/rotations/fix-end-dates'),
  autoAdvance: () => http.post('/rotations/auto-advance'),
  acceptMovement: (internId) => http.post(`/rotations/${internId}/accept-movement`),
  reassignNext: (internId, newUnitId) => http.post(`/rotations/${internId}/reassign-next`, { newUnitId }),
};

// Auto-advance API for specific intern
export const autoAdvanceAPI = {
  triggerForIntern: (internId) => http.post(`/interns/${internId}/auto-advance`),
};

// Activity logs API
export const activityAPI = {
  getRecent: (limit = 10) => http.get('/activity/recent', { params: { limit } }),
  clear: () => http.delete('/activity/clear'),
};

// Settings API
export const settingsAPI = {
  getSystem: () => http.get('/settings/system'),
  updateSystem: (data) => http.put('/settings/system', data),
};

// Health check
export const healthAPI = {
  check: () => http.get('/health'),
};

// Authentication and account recovery
export const authAPI = {
  me: () => http.get('/auth/me'),
  login: (email, password) => http.post('/auth/login', { email, password }),
  logout: () => http.post('/auth/logout'),
  register: (data) => http.post('/auth/register', data),
  forgotPassword: (email) => http.post('/auth/forgot-password', { email }),
  resetPassword: (data) => http.post('/auth/reset-password', data),
  changePassword: (data) => http.post('/auth/change-password', data),
  verifyEmail: (token) => http.post('/auth/verify-email', { token }),
  resendVerification: () => http.post('/auth/resend-verification'),
  switchOrganization: (organizationId) => http.post('/auth/switch-organization', { organizationId }),
};

// Public server configuration (registration mode, verification policy).
export const configAPI = {
  getPublic: () => http.get('/config'),
};

// Platform console. Platform Superusers only (the API enforces it).
const segment = (value) => encodeURIComponent(value);
export const platformAPI = {
  overview: () => http.get('/platform/overview'),
  listHospitals: (params = {}) => http.get('/platform/hospitals', { params }),
  getHospital: (hospitalId) => http.get(`/platform/hospitals/${segment(hospitalId)}`),
  openHospital: (hospitalId) => http.post(`/platform/hospitals/${segment(hospitalId)}/open`),
  suspendHospital: (hospitalId, reason) => http.post(`/platform/hospitals/${segment(hospitalId)}/suspend`, { reason }),
  reactivateHospital: (hospitalId) => http.post(`/platform/hospitals/${segment(hospitalId)}/reactivate`),
  listUsers: (params = {}) => http.get('/platform/users', { params }),
  deactivateUser: (userId) => http.post(`/platform/users/${segment(userId)}/deactivate`),
  reactivateUser: (userId) => http.post(`/platform/users/${segment(userId)}/reactivate`),
  listRegistrations: (status = 'pending', page = 1) => http.get('/platform/registrations', { params: { status, page } }),
  approve: (userId) => http.post(`/platform/registrations/${segment(userId)}/approve`),
  reject: (userId, reason) => http.post(`/platform/registrations/${segment(userId)}/reject`, { reason }),
  listSuperusers: () => http.get('/platform/superusers'),
  listInvitations: () => http.get('/platform/invitations'),
  invite: (email, currentPassword) => http.post('/platform/invitations', { email, currentPassword }),
  revokeInvitation: (invitationId) => http.delete(`/platform/invitations/${segment(invitationId)}`),
  auditLog: (params = {}) => http.get('/platform/audit', { params }),
  settings: () => http.get('/platform/settings'),
};

// Accepting a Platform Superuser invitation (token from the invitation link).
export const platformInvitationAPI = {
  lookup: (token) => http.post('/platform-invitations/lookup', { token }),
  accept: (data) => http.post('/platform-invitations/accept', data),
};

// Hospital workspace, staff and invitations
export const organizationAPI = {
  getCurrent: () => http.get('/organizations/current'),
  update: (data) => http.patch('/organizations/current', data),
  uploadLogo: (file) => {
    const form = new FormData();
    form.append('logo', file);
    return http.put('/organizations/current/logo', form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  removeLogo: () => http.delete('/organizations/current/logo'),
  getMembers: () => http.get('/organizations/current/members'),
  updateMember: (membershipId, data) => http.patch(`/organizations/current/members/${membershipId}`, data),
  invite: (data) => http.post('/organizations/current/invitations', data),
  revokeInvitation: (id) => http.delete(`/organizations/current/invitations/${id}`),
  getAuditLog: ({ platformOnly = false, before } = {}) => http.get('/organizations/current/audit-log', {
    params: { ...(platformOnly ? { platformOnly: 'true' } : {}), ...(before ? { before } : {}) },
  }),
};

export const invitationAPI = {
  lookup: (token) => http.post('/invitations/lookup', { token }),
  accept: (data) => http.post('/invitations/accept', data),
};

// Main API object with all endpoints
export const api = {
  // Interns
  getInterns: (params) => internsAPI.getAll(params),
  getIntern: (id) => internsAPI.getById(id),
  createIntern: (data) => internsAPI.create(data),
  updateIntern: (id, data) => internsAPI.update(id, data),
  deleteIntern: (id) => internsAPI.delete(id),
  reassignIntern: (id, data) => internsAPI.reassign(id, data),
  extendInternship: (id, data) => internsAPI.extend(id, data),
  removeExtension: (id, data) => internsAPI.removeExtension(id, data),
  getInternSchedule: (id) => internsAPI.getSchedule(id),

  // Units
  getUnits: (params) => unitsAPI.getAll(params),
  getUnit: (id) => unitsAPI.getById(id),
  createUnit: (data) => unitsAPI.create(data),
  updateUnit: (id, data) => unitsAPI.update(id, data),
  deleteUnit: (id) => unitsAPI.delete(id),
  updateUnitOrder: (order) => unitsAPI.updateOrder(order),
  getCompletedInterns: (id) => unitsAPI.getCompletedInterns(id),
  getPatients: (params) => patientsAPI.getAll(params),
  createPatient: (data) => patientsAPI.create(data),
  updatePatient: (id, data) => patientsAPI.update(id, data),
  reassignPatient: (id, data) => patientsAPI.reassign(id, data),
  deletePatient: (id) => patientsAPI.delete(id),
  getUnitsSchema: () => http.get('/units/schema'),

  // Rotations
  getRotations: (params) => rotationsAPI.getAll(params),
  getCurrentRotations: () => rotationsAPI.getCurrent(),
  getUpcomingRotations: () => rotationsAPI.getUpcoming(),
  createRotation: (data) => rotationsAPI.create(data),
  updateRotation: (id, data) => rotationsAPI.update(id, data),
  deleteRotation: (id) => rotationsAPI.delete(id),
  generateRotations: (startDate) => rotationsAPI.generate(startDate),
  autoAdvanceRotations: () => rotationsAPI.autoAdvance(),

  // Movement/Confirmation workflow
  getMovementPreview: (internId) => http.get(`/interns/${internId}/movement-preview`),
  getEligibleReassignUnits: (internId) => http.get(`/interns/${internId}/eligible-reassign-units`),
  acceptMovement: (internId) => http.post(`/rotations/${internId}/accept-movement`),
  reassignNext: (internId, selectedUnitId) => http.post(`/rotations/${internId}/reassign-next`, { newUnitId: selectedUnitId }),

  // Activity
  getRecentActivities: (limit) => activityAPI.getRecent(limit),
  clearRecentActivities: () => activityAPI.clear(),

  // Settings
  getSystemSettings: () => settingsAPI.getSystem(),
  updateSystemSettings: (data) => settingsAPI.updateSystem(data),

  // Health
  healthCheck: () => healthAPI.check(),
};

export default api;
