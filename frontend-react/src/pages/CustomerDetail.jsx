import { useCallback, useEffect, useState } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import Layout from '../components/Layout';
import FlashMessage from '../components/FlashMessage';
import api, { errorMessage } from '../services/api';
import useFlash from '../hooks/useFlash';
import soundSystem from '../utils/sounds';

export default function CustomerDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [customer, setCustomer] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [loadState, setLoadState] = useState('loading'); // loading | loaded | notfound | error
  const [loadError, setLoadError] = useState(null);
  const [message, showMessage, dismissMessage] = useFlash();
  const [activeTab, setActiveTab] = useState('active');
  const [showEditModal, setShowEditModal] = useState(false);
  const [showNewSessionModal, setShowNewSessionModal] = useState(false);
  const [showEditSessionModal, setShowEditSessionModal] = useState(false);
  const [editingSession, setEditingSession] = useState(null);

  const loadCustomerData = useCallback(
    () =>
      Promise.all([api.getCustomer(id), api.getSessions()]).then(
        ([customerData, allSessions]) => {
          setCustomer(customerData);
          setSessions((Array.isArray(allSessions) ? allSessions : []).filter((s) => String(s.customer_id) === String(id)));
          setLoadState('loaded');
        },
        (error) => {
          if (error.status === 404) {
            setLoadState('notfound');
          } else {
            setLoadError(errorMessage(error, 'Error loading customer data'));
            setLoadState('error');
          }
        }
      ),
    [id]
  );

  useEffect(() => {
    loadCustomerData();
  }, [loadCustomerData]);


  const handleUpdateCustomer = async (e) => {
    e.preventDefault();
    const formData = new FormData(e.target);
    const data = Object.fromEntries(formData);

    try {
      const result = await api.updateCustomer(id, data);
      if (result.success) {
        setShowEditModal(false);
        loadCustomerData();
        showMessage('Customer updated successfully', 'success');
      } else {
        showMessage(result.error || 'Error updating customer', 'error');
      }
    } catch (error) {
      showMessage(`Error updating customer: ${errorMessage(error)}`, 'error');
    }
  };

  const handleCreateSession = async (e) => {
    e.preventDefault();
    const formData = new FormData(e.target);
    const data = {
      ...Object.fromEntries(formData),
      customer_id: id,
    };

    try {
      const result = await api.createSession(data);
      if (result.success) {
        setShowNewSessionModal(false);
        loadCustomerData();
        showMessage('Session created successfully', 'success');
        e.target.reset();
      } else {
        showMessage(result.error || 'Error creating session', 'error');
      }
    } catch (error) {
      showMessage(`Error creating session: ${errorMessage(error)}`, 'error');
    }
  };

  const activeSessions = sessions.filter(s => s.status !== 'completed');
  const completedSessions = sessions.filter(s => s.status === 'completed');

  if (loadState === 'loading') {
    return (
      <Layout>
        <div className="flex items-center justify-center h-64">
          <div className="spinner h-12 w-12"></div>
        </div>
      </Layout>
    );
  }

  if (loadState !== 'loaded' || !customer) {
    return (
      <Layout>
        <div className="text-center py-12">
          <div className="text-5xl mb-4">{loadState === 'notfound' ? '🔍' : '⚠️'}</div>
          <p className="text-gray-300 text-lg">
            {loadState === 'notfound' ? 'Customer not found' : 'Could not load this customer'}
          </p>
          {loadError && <p className="text-red-300 mt-2">{loadError}</p>}
          <div className="flex gap-3 justify-center mt-4">
            {loadState === 'error' && (
              <button onClick={loadCustomerData} className="btn btn-primary">
                Retry
              </button>
            )}
            <Link to="/customers" className="btn btn-secondary">
              Back to Customers
            </Link>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      {/* Breadcrumb */}
      <div className="mb-6 text-sm text-gray-400">
        <Link to="/customers" className="hover:text-gray-200">Customers</Link>
        <span className="mx-2">›</span>
        <span className="text-gray-200">{customer.name}</span>
      </div>

      {/* Header */}
      <div className="flex justify-between items-start mb-8 animate-fadeIn">
        <div>
          <h1 className="text-4xl font-bold gradient-text mb-2">{customer.name}</h1>
          {customer.location && (
            <p className="text-gray-400 text-lg">📍 {customer.location}</p>
          )}
        </div>
        <div className="flex gap-3">
          <button
            onClick={() => setShowEditModal(true)}
            className="btn btn-secondary"
          >
            ⚙️ Edit Customer
          </button>
          <button
            onClick={() => navigate('/customers')}
            className="btn btn-secondary"
          >
            ← Back
          </button>
        </div>
      </div>

      <FlashMessage message={message} onDismiss={dismissMessage} />

      {/* Customer Info & Quick Actions */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-8">
        {/* Customer Info Card */}
        <div className="card">
          <div className="card-header">
            <h3 className="text-lg font-semibold text-gray-100">ℹ️ Customer Information</h3>
          </div>
          <div className="card-body space-y-3">
            {customer.contact_person && (
              <div>
                <div className="text-xs text-gray-500 uppercase">Contact Person</div>
                <div className="text-gray-200">{customer.contact_person}</div>
              </div>
            )}
            {customer.email && (
              <div>
                <div className="text-xs text-gray-500 uppercase">Email</div>
                <div className="text-gray-200">{customer.email}</div>
              </div>
            )}
            {customer.phone && (
              <div>
                <div className="text-xs text-gray-500 uppercase">Phone</div>
                <div className="text-gray-200">{customer.phone}</div>
              </div>
            )}
            {customer.address && (
              <div>
                <div className="text-xs text-gray-500 uppercase">Address</div>
                <div className="text-gray-200">{customer.address}</div>
              </div>
            )}
            {customer.contact_info && (
              <div>
                <div className="text-xs text-gray-500 uppercase">Additional Info</div>
                <div className="text-gray-200 text-sm">{customer.contact_info}</div>
              </div>
            )}
          </div>
        </div>

        {/* Stats Card */}
        <div className="card">
          <div className="card-header">
            <h3 className="text-lg font-semibold text-gray-100">📊 Statistics</h3>
          </div>
          <div className="card-body">
            <div className="grid grid-cols-2 gap-4">
              <div className="text-center bg-gray-700/50 rounded-lg p-4">
                <div className="text-3xl font-bold text-blue-400">{sessions.length}</div>
                <div className="text-xs text-gray-400">Total Sessions</div>
              </div>
              <div className="text-center bg-gray-700/50 rounded-lg p-4">
                <div className="text-3xl font-bold text-green-400">{activeSessions.length}</div>
                <div className="text-xs text-gray-400">Active Sessions</div>
              </div>
            </div>
          </div>
        </div>

        {/* Quick Actions Card */}
        <div className="card">
          <div className="card-header">
            <h3 className="text-lg font-semibold text-gray-100">⚡ Quick Actions</h3>
          </div>
          <div className="card-body space-y-2">
            <button
              onClick={() => setShowNewSessionModal(true)}
              className="btn btn-primary w-full"
            >
              ➕ New PM Session
            </button>
            <button
              onClick={() => navigate(`/nodes/${customer.id}`)}
              className="btn btn-success w-full"
            >
              📤 Import Nodes
            </button>
            <button
              onClick={() => navigate(`/nodes/${customer.id}`)}
              className="btn btn-secondary w-full"
            >
              👁️ View Nodes
            </button>
            <button
              onClick={() => showMessage('I&I Session creation coming soon', 'info')}
              className="btn btn-secondary w-full"
            >
              🔧 New I&I Session
            </button>
          </div>
        </div>
      </div>

      {/* Sessions Tabs */}
      <div className="card">
        <div className="card-header">
          <div className="flex gap-4 border-b border-gray-700">
            <button
              onClick={() => setActiveTab('active')}
              className={`pb-2 px-4 font-medium transition-colors ${
                activeTab === 'active'
                  ? 'text-blue-400 border-b-2 border-blue-400'
                  : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              Active Sessions ({activeSessions.length})
            </button>
            <button
              onClick={() => setActiveTab('completed')}
              className={`pb-2 px-4 font-medium transition-colors ${
                activeTab === 'completed'
                  ? 'text-blue-400 border-b-2 border-blue-400'
                  : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              Completed Sessions ({completedSessions.length})
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="table-dark">
            <thead>
              <tr>
                <th>Session Name</th>
                <th>Type</th>
                <th>Created</th>
                {activeTab === 'completed' && <th>Completed</th>}
                <th>Cabinets</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {(activeTab === 'active' ? activeSessions : completedSessions).length === 0 ? (
                <tr>
                  <td colSpan={activeTab === 'completed' ? 6 : 5} className="text-center py-12 text-gray-400">
                    No {activeTab} sessions found.
                  </td>
                </tr>
              ) : (
                (activeTab === 'active' ? activeSessions : completedSessions).map((session) => (
                  <tr key={session.id}>
                    <td className="font-medium text-gray-200">{session.session_name}</td>
                    <td>
                      <span className="badge badge-blue">
                        {(session.session_type || 'PM').toUpperCase()}
                      </span>
                    </td>
                    <td>{new Date(session.created_at).toLocaleDateString()}</td>
                    {activeTab === 'completed' && (
                      <td>{session.completed_at ? new Date(session.completed_at).toLocaleDateString() : 'N/A'}</td>
                    )}
                    <td>{session.cabinet_count || 0} cabinets</td>
                    <td>
                      <div className="flex gap-2">
                        <Link
                          to={`/session/${session.id}`}
                          className="text-blue-400 hover:text-blue-300 font-medium"
                        >
                          Open
                        </Link>
                        <button
                          onClick={() => {
                            setEditingSession(session);
                            setShowEditSessionModal(true);
                          }}
                          className="text-gray-400 hover:text-gray-300 font-medium"
                        >
                          Edit
                        </button>
                        {activeTab === 'active' && (
                          <button
                            onClick={async () => {
                              if (!confirm(`Mark "${session.session_name}" as completed?`)) return;
                              try {
                                const result = await api.completeSession(session.id);
                                if (result.success) {
                                  soundSystem.playSuccess();
                                  loadCustomerData();
                                  showMessage('Session completed', 'success');
                                } else {
                                  soundSystem.playError();
                                  showMessage('Error completing session', 'error');
                                }
                              } catch (error) {
                                soundSystem.playError();
                                showMessage(`Error completing session: ${errorMessage(error)}`, 'error');
                              }
                            }}
                            className="text-green-400 hover:text-green-300 font-medium"
                          >
                            Complete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Edit Customer Modal */}
      {showEditModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-2xl w-full mx-4 border border-gray-700">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center">
              <h3 className="text-lg font-semibold text-gray-100">Edit Customer</h3>
              <button
                onClick={() => setShowEditModal(false)}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>
            <form onSubmit={handleUpdateCustomer}>
              <div className="px-6 py-4 space-y-4 max-h-96 overflow-y-auto">
                <div>
                  <label className="form-label">Customer Name *</label>
                  <input
                    type="text"
                    name="name"
                    required
                    defaultValue={customer.name}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Location</label>
                  <input
                    type="text"
                    name="location"
                    defaultValue={customer.location}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Contact Info</label>
                  <textarea
                    name="contact_info"
                    rows="3"
                    defaultValue={customer.contact_info}
                    className="form-textarea"
                  ></textarea>
                </div>
                <div>
                  <label className="form-label">Contact Person</label>
                  <input
                    type="text"
                    name="contact_person"
                    defaultValue={customer.contact_person}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Email</label>
                  <input
                    type="email"
                    name="email"
                    defaultValue={customer.email}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Phone</label>
                  <input
                    type="tel"
                    name="phone"
                    defaultValue={customer.phone}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Address</label>
                  <textarea
                    name="address"
                    rows="2"
                    defaultValue={customer.address}
                    className="form-textarea"
                  ></textarea>
                </div>
              </div>
              <div className="px-6 py-4 border-t border-gray-700 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowEditModal(false)}
                  className="btn btn-secondary"
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  Update Customer
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* New Session Modal */}
      {showNewSessionModal && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-md w-full mx-4 border border-gray-700">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center">
              <h3 className="text-lg font-semibold text-gray-100">New PM Session</h3>
              <button
                onClick={() => setShowNewSessionModal(false)}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>
            <form onSubmit={handleCreateSession}>
              <div className="px-6 py-4 space-y-4">
                <div>
                  <label className="form-label">Session Date *</label>
                  <input
                    type="date"
                    name="session_date"
                    required
                    defaultValue={new Date().toISOString().split('T')[0]}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Session Name (Auto-generated)</label>
                  <input
                    type="text"
                    name="session_name"
                    value={`PM-${new Date().getMonth() + 1}/${new Date().getDate()}/${new Date().getFullYear()}`}
                    readOnly
                    className="form-input bg-gray-700/50"
                  />
                </div>
              </div>
              <div className="px-6 py-4 border-t border-gray-700 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowNewSessionModal(false)}
                  className="btn btn-secondary"
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  Create Session
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Session Modal */}
      {showEditSessionModal && editingSession && (
        <div className="modal-backdrop">
          <div className="bg-gray-800 rounded-lg shadow-2xl max-w-md w-full mx-4 border border-gray-700">
            <div className="px-6 py-4 border-b border-gray-700 flex justify-between items-center">
              <h3 className="text-lg font-semibold text-gray-100">Edit Session</h3>
              <button
                onClick={() => {
                  setShowEditSessionModal(false);
                  setEditingSession(null);
                }}
                className="text-gray-400 hover:text-gray-200 text-2xl"
              >
                ×
              </button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const formData = new FormData(e.target);
                const data = Object.fromEntries(formData);

                try {
                  const result = await api.updateSession(editingSession.id, data);
                  if (result.success) {
                    soundSystem.playSuccess();
                    setShowEditSessionModal(false);
                    setEditingSession(null);
                    loadCustomerData();
                    showMessage('Session updated successfully', 'success');
                  } else {
                    soundSystem.playError();
                    showMessage(result.error || 'Error updating session', 'error');
                  }
                } catch (error) {
                  soundSystem.playError();
                  showMessage(`Error updating session: ${errorMessage(error)}`, 'error');
                }
              }}
            >
              <div className="px-6 py-4 space-y-4">
                <div>
                  <label className="form-label">Session Name *</label>
                  <input
                    type="text"
                    name="session_name"
                    required
                    defaultValue={editingSession.session_name}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Status</label>
                  <select
                    name="status"
                    defaultValue={editingSession.status || 'active'}
                    className="form-select"
                  >
                    <option value="active">Active</option>
                    <option value="completed">Completed</option>
                  </select>
                </div>
              </div>
              <div className="px-6 py-4 border-t border-gray-700 flex justify-between">
                <button
                  type="button"
                  onClick={async () => {
                    if (!confirm(`Delete "${editingSession.session_name}" and all associated data?`)) return;
                    try {
                      const result = await api.deleteSession(editingSession.id);
                      if (result.success) {
                        soundSystem.playSuccess();
                        setShowEditSessionModal(false);
                        setEditingSession(null);
                        loadCustomerData();
                        showMessage('Session deleted successfully', 'success');
                      } else {
                        soundSystem.playError();
                        showMessage('Error deleting session', 'error');
                      }
                    } catch (error) {
                      soundSystem.playError();
                      showMessage(`Error deleting session: ${errorMessage(error)}`, 'error');
                    }
                  }}
                  className="btn btn-danger"
                >
                  Delete
                </button>
                <div className="flex gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setShowEditSessionModal(false);
                      setEditingSession(null);
                    }}
                    className="btn btn-secondary"
                  >
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary">
                    Save Changes
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </Layout>
  );
}
