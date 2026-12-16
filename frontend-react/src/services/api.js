// API Service Layer - handles all backend communication
const API_BASE = ''; // Empty since we're on the same server
const DEFAULT_TIMEOUT_MS = 30000;

/**
 * Error thrown for any failed request: network failure, timeout, non-2xx
 * status, or a response that is not what the caller expected (for example the
 * SPA index.html served for an unknown /api route).
 */
export class ApiError extends Error {
  constructor(message, { status = 0, code = null, data = null, endpoint = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status; // 0 = network error / timeout
    this.code = code; // e.g. 'timeout', 'network', 'unauthorized', 'bad_response', or server error code
    this.data = data;
    this.endpoint = endpoint;
  }

  get isUnauthorized() {
    return this.status === 401;
  }

  get isNotFound() {
    return this.status === 404;
  }

  get isConflict() {
    return this.status === 409;
  }
}

/** Human readable message for any error thrown by the api layer (or anything else). */
export function errorMessage(error, fallback = 'Unexpected error') {
  if (!error) return fallback;
  if (typeof error === 'string') return error;
  return error.message || fallback;
}

// Endpoints whose 401 is an expected answer and must not trigger the
// "session expired" redirect.
const AUTH_ENDPOINTS = ['/login', '/register', '/logout', '/api/auth/check'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function filenameFromDisposition(header) {
  if (!header) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      return star[1];
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1] : null;
}

class ApiService {
  constructor() {
    this.unauthorizedHandler = null;
  }

  /** AuthProvider registers a handler that clears auth and redirects to login. */
  setUnauthorizedHandler(handler) {
    this.unauthorizedHandler = handler;
  }

  /**
   * Perform a request.
   * options:
   *   method, headers, signal, keepalive
   *   body:     a plain object/array (sent as JSON), a JSON string, FormData, Blob...
   *   timeout:  ms before the request is aborted (default 30 s, 0 = none)
   *   responseType: 'json' (default) | 'blob' | 'text'
   * Resolves with the parsed body (json/text) or { blob, filename } (blob).
   * Rejects with ApiError on network error, timeout, non-2xx status or an
   * unexpected (non-JSON) response.
   */
  async request(endpoint, options = {}) {
    const {
      body,
      headers = {},
      timeout = DEFAULT_TIMEOUT_MS,
      responseType = 'json',
      signal: externalSignal,
      ...rest
    } = options;

    const finalHeaders = { ...headers };
    let finalBody = body;
    if (Array.isArray(body) || isPlainObject(body)) {
      finalBody = JSON.stringify(body);
      finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
    } else if (typeof body === 'string') {
      // Every string body in this app is JSON.stringify output.
      finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
    }
    if (responseType === 'json') {
      finalHeaders.Accept = finalHeaders.Accept || 'application/json';
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = timeout > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeout)
      : null;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    let response;
    try {
      response = await fetch(`${API_BASE}${endpoint}`, {
        ...rest,
        body: finalBody,
        headers: finalHeaders,
        credentials: 'include', // Always include cookies for session auth
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      if (timedOut) {
        throw new ApiError(`The server did not answer within ${Math.round(timeout / 1000)} s`, {
          code: 'timeout',
          endpoint,
        });
      }
      if (error?.name === 'AbortError') {
        throw new ApiError('Request cancelled', { code: 'aborted', endpoint });
      }
      throw new ApiError('Cannot reach the server. Check that Cabinet PM is running.', {
        code: 'network',
        endpoint,
      });
    }

    try {
      const contentType = response.headers.get('content-type') || '';
      const isJson = contentType.includes('application/json');

      if (!response.ok) {
        let data = null;
        try {
          data = isJson ? await response.json() : await response.text();
        } catch {
          data = null;
        }
        const serverMessage =
          (data && typeof data === 'object' && (data.message || data.error)) || null;
        const code =
          response.status === 401
            ? 'unauthorized'
            : (data && typeof data === 'object' && typeof data.error === 'string' ? data.error : null);
        const message =
          response.status === 401
            ? 'Your session has expired. Please log in again.'
            : serverMessage || `Request failed (HTTP ${response.status})`;
        const apiError = new ApiError(message, { status: response.status, code, data, endpoint });

        if (
          response.status === 401 &&
          this.unauthorizedHandler &&
          !AUTH_ENDPOINTS.some((p) => endpoint.startsWith(p))
        ) {
          this.unauthorizedHandler(apiError);
        }
        throw apiError;
      }

      if (responseType === 'blob') {
        if (isJson) {
          // A JSON body where a file was expected is an error report.
          const data = await response.json().catch(() => null);
          throw new ApiError((data && (data.error || data.message)) || 'Server did not return a file', {
            status: response.status,
            code: 'bad_response',
            data,
            endpoint,
          });
        }
        if (contentType.includes('text/html')) {
          throw new ApiError('Server did not return a file (endpoint missing?)', {
            status: 404,
            code: 'bad_response',
            endpoint,
          });
        }
        const blob = await response.blob();
        return {
          blob,
          filename: filenameFromDisposition(response.headers.get('content-disposition')),
        };
      }

      if (responseType === 'text') {
        return await response.text();
      }

      if (response.status === 204) return null;
      if (!isJson) {
        // The SPA catch-all answers unknown GET /api/* routes with index.html.
        throw new ApiError('Unexpected response from server (endpoint missing?)', {
          status: contentType.includes('text/html') ? 404 : response.status,
          code: 'bad_response',
          endpoint,
        });
      }
      try {
        return await response.json();
      } catch {
        throw new ApiError('Server sent an invalid JSON response', {
          status: response.status,
          code: 'bad_response',
          endpoint,
        });
      }
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  /** Request a binary file; resolves { blob, filename }. */
  async requestBlob(endpoint, options = {}) {
    return this.request(endpoint, { timeout: 180000, ...options, responseType: 'blob' });
  }

  // Auth
  async checkAuth() {
    return this.request('/api/auth/check', { timeout: 10000 });
  }

  async login(username, password) {
    return this.request('/login', {
      method: 'POST',
      body: { username, password },
    });
  }

  async register(userData) {
    return this.request('/register', {
      method: 'POST',
      body: userData,
    });
  }

  async logout() {
    return this.request('/logout', { method: 'POST' });
  }

  // Dashboard
  async getDashboardStats() {
    return this.request('/api/dashboard/stats');
  }

  // Customers
  async getCustomers() {
    return this.request('/api/customers');
  }

  async getCustomersWithCounts() {
    return this.request('/api/customers/with-counts');
  }

  async getCustomer(id) {
    return this.request(`/api/customers/${encodeURIComponent(id)}`);
  }

  async createCustomer(customerData) {
    return this.request('/api/customers', {
      method: 'POST',
      body: customerData,
    });
  }

  async updateCustomer(id, customerData) {
    return this.request(`/api/customers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: customerData,
    });
  }

  async deleteCustomer(id) {
    return this.request(`/api/customers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async bulkImportCustomers(customersData) {
    return this.request('/api/customers/bulk-import', {
      method: 'POST',
      body: customersData,
    });
  }

  // Sessions
  async getSessions() {
    return this.request('/api/sessions/all');
  }

  async getSession(id) {
    return this.request(`/api/sessions/${encodeURIComponent(id)}`);
  }

  async createSession(sessionData) {
    return this.request('/api/sessions', {
      method: 'POST',
      body: sessionData,
    });
  }

  async updateSession(id, sessionData) {
    return this.request(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: sessionData,
    });
  }

  async deleteSession(id) {
    return this.request(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async completeSession(id) {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/complete`, { method: 'PUT' });
  }

  async duplicateSession(id, newSessionName) {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/duplicate`, {
      method: 'POST',
      body: { session_name: newSessionName },
    });
  }

  // Locations
  async addLocation(sessionId, locationName) {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/locations`, {
      method: 'POST',
      body: { location_name: locationName },
    });
  }

  // Cabinets
  async getCabinet(cabinetId) {
    return this.request(`/api/cabinets/${encodeURIComponent(cabinetId)}`);
  }

  async createCabinet(cabinetData) {
    return this.request('/api/cabinets', {
      method: 'POST',
      body: cabinetData,
    });
  }

  async updateCabinet(id, cabinetData, options = {}) {
    return this.request(`/api/cabinets/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: cabinetData,
      ...options,
    });
  }

  async deleteCabinet(id) {
    return this.request(`/api/cabinets/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async bulkImportCabinets(sessionId, cabinetsData) {
    return this.request('/api/cabinets/bulk-import', {
      method: 'POST',
      body: { session_id: sessionId, cabinets: cabinetsData },
    });
  }

  // Nodes
  async getNodes(customerId, sessionId = null) {
    const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return this.request(`/api/customers/${encodeURIComponent(customerId)}/nodes${query}`);
  }

  async createNode(customerId, nodeData) {
    return this.request(`/api/customers/${encodeURIComponent(customerId)}/nodes/import`, {
      method: 'POST',
      body: { nodes: [nodeData], merge: true },
    });
  }

  async updateNode(id, nodeData) {
    return this.request(`/api/nodes/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: nodeData,
    });
  }

  async deleteNode(id) {
    return this.request(`/api/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async deleteAllNodes(customerId) {
    return this.request(`/api/customers/${encodeURIComponent(customerId)}/nodes`, { method: 'DELETE' });
  }

  async bulkImportNodes(customerId, nodesData, { replace = false, filename = null } = {}) {
    return this.request(`/api/customers/${encodeURIComponent(customerId)}/nodes/import`, {
      method: 'POST',
      body: { nodes: nodesData, merge: !replace, replace, filename },
      timeout: 120000,
    });
  }

  async assignNode(nodeId, cabinetId) {
    return this.request(`/api/nodes/${encodeURIComponent(nodeId)}/assign`, {
      method: 'POST',
      body: { cabinet_id: cabinetId },
    });
  }

  async unassignNode(nodeId) {
    return this.request(`/api/nodes/${encodeURIComponent(nodeId)}/unassign`, { method: 'POST' });
  }

  // Session sub-resources
  async getNodeMaintenance(sessionId) {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/node-maintenance`);
  }

  async saveNodeMaintenance(sessionId, partialMap) {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/node-maintenance`, {
      method: 'POST',
      body: partialMap,
    });
  }

  async getDiagnostics(sessionId) {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`);
  }

  async addDiagnostic(sessionId, diagnostic) {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`, {
      method: 'POST',
      body: diagnostic,
    });
  }

  async deleteDiagnostic(sessionId, diagnosticId) {
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/diagnostics/${encodeURIComponent(diagnosticId)}`,
      { method: 'DELETE' }
    );
  }

  /** Resolves null when the session has no notes yet (server answers 404 or {}). */
  async getPMNotes(sessionId) {
    try {
      return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/pm-notes`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404 && error.code !== 'bad_response') return null;
      throw error;
    }
  }

  async savePMNotes(sessionId, notes, options = {}) {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/pm-notes`, {
      method: 'POST',
      body: notes,
      ...options,
    });
  }

  async getCSVHistory() {
    return this.request('/api/csv-history');
  }

  // Sync (see CONTRACT.md "Sync HTTP API")
  async getSyncStatus() {
    return this.request('/api/sync/status', { timeout: 10000 });
  }

  async runSync(kind) {
    if (!['full', 'push', 'pull'].includes(kind)) throw new Error(`Unknown sync kind ${kind}`);
    // A sync may legitimately take minutes on a slow link; the server answers
    // quickly with success:false when the master is unreachable.
    return this.request(`/api/sync/${kind}`, { method: 'POST', timeout: 15 * 60 * 1000 });
  }

  // PDF Generation (binary downloads)
  async generateSessionPDF(sessionId, options = {}) {
    const id = encodeURIComponent(sessionId);
    try {
      return await this.requestBlob(`/api/sessions/${id}/pdf`, { method: 'POST', body: options });
    } catch (error) {
      // Older servers only have the combined export route.
      if (error instanceof ApiError && error.status === 404) {
        return this.requestBlob(`/api/sessions/${id}/export-pdfs`, { method: 'POST', body: options });
      }
      throw error;
    }
  }

  async generateCabinetPDF(cabinetId) {
    return this.requestBlob(`/api/cabinets/${encodeURIComponent(cabinetId)}/pdf`, { method: 'POST' });
  }
}

export default new ApiService();
