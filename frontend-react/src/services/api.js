// API Service Layer - handles all backend communication
const API_BASE = '';  // Empty since we're on the same server

class ApiService {
  async request(endpoint, options = {}) {
    try {
      const response = await fetch(`${API_BASE}${endpoint}`, {
        ...options,
        credentials: 'include', // Always include cookies for session auth
        headers: {
          'Content-Type': 'application/json',
          ...options.headers,
        },
      });

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        const text = await response.text();
        const snippet = text.slice(0, 80).replace(/\s+/g, ' ');
        throw new Error(
          response.status === 404
            ? `API not found (${endpoint}). Restart the tablet server to load new routes.`
            : `Expected JSON from ${endpoint} but got ${contentType || 'non-JSON'} (${response.status}): ${snippet}`
        );
      }

      const data = await response.json();
      return data;
    } catch (error) {
      console.error('API Error:', error);
      throw error;
    }
  }

  // Auth
  async login(username, password) {
    return this.request('/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
  }

  async register(userData) {
    return this.request('/register', {
      method: 'POST',
      body: JSON.stringify(userData),
    });
  }

  async logout() {
    return this.request('/logout', { method: 'POST' });
  }

  // Dashboard
  async getDashboardStats() {
    return this.request('/api/dashboard/stats');
  }

  async getAnalyticsOverview(weeks = 12) {
    return this.request(`/api/analytics/overview?weeks=${encodeURIComponent(weeks)}`);
  }

  async getControllerHistory(customerId) {
    return this.request(`/api/customers/${customerId}/controller-history`);
  }

  async getPowerSupplyHistory(customerId) {
    return this.request(`/api/customers/${customerId}/power-supply-history`);
  }

  async sessionTimer(id, body) {
    return this.request(`/api/sessions/${id}/timer`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // Customers
  async getCustomers() {
    return this.request('/api/customers');
  }

  async getCustomersWithCounts() {
    return this.request('/api/customers/with-counts');
  }

  async getCustomer(id) {
    return this.request(`/api/customers/${id}`);
  }

  async getCustomerMetricHistory(customerId) {
    return this.request(`/api/customers/${customerId}/metric-history`);
  }

  async getCustomerNotes(customerId) {
    return this.request(`/api/customers/${customerId}/notes`);
  }

  async addCustomerNote(customerId, note) {
    return this.request(`/api/customers/${customerId}/notes`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    });
  }

  async updateCustomerNote(customerId, noteId, note) {
    return this.request(`/api/customers/${customerId}/notes/${noteId}`, {
      method: 'PUT',
      body: JSON.stringify({ note }),
    });
  }

  async deleteCustomerNote(customerId, noteId) {
    return this.request(`/api/customers/${customerId}/notes/${noteId}`, {
      method: 'DELETE',
    });
  }

  async createCustomer(customerData) {
    return this.request('/api/customers', {
      method: 'POST',
      body: JSON.stringify(customerData),
    });
  }

  async updateCustomer(id, customerData) {
    return this.request(`/api/customers/${id}`, {
      method: 'PUT',
      body: JSON.stringify(customerData),
    });
  }

  async deleteCustomer(id) {
    return this.request(`/api/customers/${id}`, { method: 'DELETE' });
  }

  async bulkImportCustomers(customersData) {
    return this.request('/api/customers/bulk-import', {
      method: 'POST',
      body: JSON.stringify(customersData),
    });
  }

  /**
   * ZIP: cabinet-pm-customer-import-bundle/v1 (registration/SystemRegistration.xml + fhx/AllExtracts.xlsx, optional manifest.json).
   * Field name must be "bundle" — do not send JSON Content-Type (browser sets multipart boundary).
   */
  async uploadCustomerImportBundle(customerId, file) {
    const form = new FormData();
    form.append('bundle', file);
    try {
      const response = await fetch(`${API_BASE}/api/customers/${customerId}/import-bundle`, {
        method: 'POST',
        credentials: 'include',
        body: form,
      });
      const data = await response.json().catch(() => ({}));
      return { ...data, _httpStatus: response.status, _ok: response.ok };
    } catch (error) {
      console.error('API Error:', error);
      throw error;
    }
  }

  // Sessions
  async getSessions() {
    return this.request('/api/sessions/all');
  }

  async getSession(id) {
    return this.request(`/api/sessions/${id}`);
  }

  async createSession(sessionData) {
    return this.request('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(sessionData),
    });
  }

  async updateSession(id, sessionData) {
    return this.request(`/api/sessions/${id}`, {
      method: 'PUT',
      body: JSON.stringify(sessionData),
    });
  }

  async deleteSession(id) {
    return this.request(`/api/sessions/${id}`, { method: 'DELETE' });
  }

  async saveSessionSignoff(id, signoff) {
    return this.request(`/api/sessions/${id}/signoff`, { method: 'PUT', body: JSON.stringify(signoff) });
  }

  async getPeopleSuggestions() {
    return this.request('/api/sessions/people');
  }

  async saveSessionPreparedBy(id, people) {
    return this.request(`/api/sessions/${id}/prepared-by`, { method: 'PUT', body: JSON.stringify({ people }) });
  }

  async getCabinetPhotos(cabinetId) {
    return this.request(`/api/cabinets/${cabinetId}/photos`);
  }

  async addCabinetPhoto(cabinetId, data, caption = '') {
    return this.request(`/api/cabinets/${cabinetId}/photos`, { method: 'POST', body: JSON.stringify({ data, caption }) });
  }

  async deleteCabinetPhoto(cabinetId, photoId) {
    return this.request(`/api/cabinets/${cabinetId}/photos/${photoId}`, { method: 'DELETE' });
  }

  async activateSession(id) {
    return this.request(`/api/sessions/${id}/activate`, { method: 'POST', body: '{}' });
  }

  async completeSession(id, options = {}) {
    return this.request(`/api/sessions/${id}/complete`, {
      method: 'PUT',
      body: JSON.stringify(options),
    });
  }

  async duplicateSession(id, newSessionNameOrOptions) {
    const body =
      typeof newSessionNameOrOptions === 'object' && newSessionNameOrOptions !== null
        ? newSessionNameOrOptions
        : { session_name: newSessionNameOrOptions };
    return this.request(`/api/sessions/${id}/duplicate`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // Cabinets
  async getCabinet(cabinetId) {
    return this.request(`/api/cabinets/${cabinetId}`);
  }

  async createCabinet(cabinetData) {
    return this.request('/api/cabinets', {
      method: 'POST',
      body: JSON.stringify(cabinetData),
    });
  }

  async updateCabinet(id, cabinetData) {
    return this.request(`/api/cabinets/${id}`, {
      method: 'PUT',
      body: JSON.stringify(cabinetData),
    });
  }

  async markCabinetComplete(cabinetId) {
    return this.request(`/api/cabinets/${cabinetId}/complete`, { method: 'PUT' });
  }

  async uncompleteCabinet(cabinetId) {
    return this.request(`/api/cabinets/${cabinetId}/uncomplete`, { method: 'PUT' });
  }

  async bulkCompleteCabinets(sessionId) {
    return this.request(`/api/cabinets/session/${sessionId}/complete-all`, { method: 'PUT' });
  }

  async deleteCabinet(id) {
    const response = await fetch(`${API_BASE}/api/cabinets/${id}`, {
      method: 'DELETE',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
    });
    const contentType = response.headers.get('content-type') || '';
    const data = contentType.includes('application/json')
      ? await response.json()
      : { success: false, error: `Delete failed (${response.status})` };
    if (!response.ok) {
      return { success: false, error: data.error || data.message || `Delete failed (${response.status})` };
    }
    return data;
  }

  async bulkImportCabinets(sessionId, cabinetsData) {
    return this.request('/api/cabinets/bulk-import', {
      method: 'POST',
      body: JSON.stringify({ session_id: sessionId, cabinets: cabinetsData }),
    });
  }

  // Nodes
  async getNodes(customerId, sessionId) {
    const q = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return this.request(`/api/customers/${customerId}/nodes${q}`);
  }

  async createNode(customerId, nodeData) {
    return this.request(`/api/customers/${customerId}/nodes/import`, {
      method: 'POST',
      body: JSON.stringify({ nodes: [nodeData], merge: true }),
    });
  }

  async updateNode(id, nodeData) {
    return this.request(`/api/nodes/${id}`, {
      method: 'PUT',
      body: JSON.stringify(nodeData),
    });
  }

  async deleteNode(id) {
    return this.request(`/api/nodes/${id}`, { method: 'DELETE' });
  }

  async deleteAllNodes(customerId) {
    return this.request(`/api/customers/${customerId}/nodes`, { method: 'DELETE' });
  }

  async bulkImportNodes(customerId, nodesData) {
    return this.request(`/api/customers/${customerId}/nodes/import`, {
      method: 'POST',
      body: JSON.stringify({ nodes: nodesData, merge: true }),
    });
  }

  // PDF Generation (returns blob, not JSON)
  async generateSessionPDF(sessionId, options = {}) {
    try {
      const response = await fetch(`/api/sessions/${sessionId}/export-pdfs`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(options),
      });

      if (!response.ok) {
        throw new Error('Failed to generate PDF');
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = url;
      a.download = `PM-Session-Report-${new Date().toISOString().split('T')[0]}.pdf`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);

      return { success: true };
    } catch (error) {
      console.error('PDF Generation Error:', error);
      return { success: false, error: error.message };
    }
  }

  async generateCabinetPDF(cabinetId) {
    try {
      const response = await fetch(`/api/cabinets/${cabinetId}/pdf`, {
        method: 'POST',
        credentials: 'include',
      });

      if (!response.ok) {
        throw new Error('Failed to generate PDF');
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = url;
      a.download = `Cabinet-PM-Report-${new Date().toISOString().split('T')[0]}.pdf`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);

      return { success: true };
    } catch (error) {
      console.error('PDF Generation Error:', error);
      return { success: false, error: error.message };
    }
  }

  // I&I Document PDF Generation
  async generateIIDocumentPDF(documentId) {
    try {
      const response = await fetch(`/api/ii-documents/${documentId}/export-pdf`, {
        method: 'POST',
        credentials: 'include',
      });

      if (!response.ok) {
        throw new Error('Failed to generate PDF');
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = url;
      a.download = `II-Document-${new Date().toISOString().split('T')[0]}.pdf`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);

      return { success: true };
    } catch (error) {
      console.error('PDF Generation Error:', error);
      return { success: false, error: error.message };
    }
  }

  // Export all I&I documents in a session as combined PDF
  async generateAllIIPDFs(sessionId) {
    try {
      const response = await fetch(`/api/sessions/${sessionId}/export-all-ii-pdfs`, {
        method: 'POST',
        credentials: 'include',
      });

      if (!response.ok) {
        throw new Error('Failed to generate combined PDF');
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = url;
      a.download = `ECI-II-Report-${new Date().toISOString().split('T')[0]}.pdf`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);

      return { success: true };
    } catch (error) {
      console.error('PDF Generation Error:', error);
      return { success: false, error: error.message };
    }
  }
}

export default new ApiService();
