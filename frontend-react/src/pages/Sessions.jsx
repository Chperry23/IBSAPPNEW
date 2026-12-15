import { useState, useEffect, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, X, Check, Copy, Pencil, Trash2, ExternalLink, MoreHorizontal, MapPin, StickyNote, GitBranch, Play } from 'lucide-react';
import Layout from '../components/Layout';
import api from '../services/api';
import soundSystem from '../utils/sounds';
import NewSessionDialog from '../components/NewSessionDialog';
import UpcomingSessions from '../components/UpcomingSessions';
import { confirmDialog } from '../components/ConfirmDialog';
import FlashMessage, { useFlashMessage } from '../components/FlashMessage';
import { SCHEDULE_LEAD_DAYS, formatScheduledDate } from '../utils/sessionSchedule';

function statusBadgeClass(status) {
  if (status === 'completed') return 'badge-green';
  if (status === 'scheduled') return 'badge-yellow';
  return 'badge-blue';
}

function SessionMetaTags({ session }) {
  const locationCount = Number(session.location_count) || 0;
  const notesCount = Number(session.site_notes_count) || 0;
  const partialNodes = session.node_scope === 'selected';
  const isIi = session.session_type === 'ii';

  if (!locationCount && !notesCount && !partialNodes && !isIi) return null;

  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {isIi && <span className="badge badge-gray">I&amp;I</span>}
      {partialNodes && (
        <span className="badge badge-blue inline-flex items-center gap-1" title="Only selected nodes are in scope">
          <GitBranch className="h-3 w-3" aria-hidden />
          Partial nodes
        </span>
      )}
      {locationCount > 0 && (
        <span className="badge badge-gray inline-flex items-center gap-1" title={`${locationCount} location(s)`}>
          <MapPin className="h-3 w-3" aria-hidden />
          {locationCount} location{locationCount !== 1 ? 's' : ''}
        </span>
      )}
      {notesCount > 0 && (
        <Link
          to={`/customer/${session.customer_id}?tab=notes`}
          className="badge badge-yellow inline-flex items-center gap-1 hover:brightness-110"
          title="Customer has site notes — review before PM"
          onClick={(e) => e.stopPropagation()}
        >
          <StickyNote className="h-3 w-3" aria-hidden />
          Site notes
        </Link>
      )}
    </div>
  );
}

function SessionRowActions({
  session,
  menuOpen,
  onToggleMenu,
  onCloseMenu,
  onEdit,
  onDuplicate,
  onComplete,
  onDelete,
  onMakeActive,
}) {
  const menuRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return;
    // Sessions render twice (portrait cards and the wide table); each copy owns its own menu id.
    const onDoc = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) onCloseMenu();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') onCloseMenu();
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen, onCloseMenu]);

  const isActive = (session.status || 'active') === 'active';
  const isScheduled = session.status === 'scheduled';

  return (
    <div className="flex items-center gap-1.5 whitespace-nowrap" ref={menuRef}>
      <Link to={`/session/${session.id}`} className="btn btn-primary min-h-11">
        <ExternalLink className="h-3.5 w-3.5" aria-hidden />
        Open
      </Link>
      <div className="relative">
        <button
          type="button"
          className="btn btn-secondary min-h-11 min-w-11 !px-2"
          aria-label="More actions"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          onClick={(e) => {
            e.stopPropagation();
            onToggleMenu();
          }}
        >
          <MoreHorizontal className="h-4 w-4" aria-hidden />
        </button>
        {menuOpen && (
          <div
            role="menu"
            className="absolute right-0 z-30 mt-1 min-w-[11rem] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--surface)] py-1 shadow-xl shadow-black/40"
          >
            <button
              type="button"
              role="menuitem"
              className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm text-gray-200 hover:bg-[var(--surface-hover)]"
              onClick={() => {
                onCloseMenu();
                onEdit();
              }}
            >
              <Pencil className="h-3.5 w-3.5 text-gray-400" aria-hidden />
              Edit
            </button>
            {isScheduled && onMakeActive && (
              <button
                type="button"
                role="menuitem"
                className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm text-amber-200 hover:bg-[var(--surface-hover)]"
                onClick={() => {
                  onCloseMenu();
                  onMakeActive();
                }}
              >
                <Play className="h-3.5 w-3.5" aria-hidden />
                Make active
              </button>
            )}
            {isActive && (
              <button
                type="button"
                role="menuitem"
                className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm text-emerald-300 hover:bg-[var(--surface-hover)]"
                onClick={() => {
                  onCloseMenu();
                  onComplete();
                }}
              >
                <Check className="h-3.5 w-3.5" aria-hidden />
                Complete
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm text-gray-200 hover:bg-[var(--surface-hover)]"
              onClick={() => {
                onCloseMenu();
                onDuplicate();
              }}
            >
              <Copy className="h-3.5 w-3.5 text-gray-400" aria-hidden />
              Duplicate
            </button>
            <div className="my-1 border-t border-[var(--border-subtle)]" />
            <button
              type="button"
              role="menuitem"
              className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm text-red-300 hover:bg-red-950/40"
              onClick={() => {
                onCloseMenu();
                onDelete();
              }}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden />
              Delete
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export default function Sessions() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [sessions, setSessions] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState(() => {
    const fromUrl = searchParams.get('status');
    return ['active', 'scheduled', 'completed'].includes(fromUrl) ? fromUrl : '';
  });
  const [customerFilter, setCustomerFilter] = useState('');
  const [showNewModal, setShowNewModal] = useState(false);
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [selectedSession, setSelectedSession] = useState(null);
  const { message, showMessage, dismiss: dismissMessage } = useFlashMessage();
  const [actionsMenuId, setActionsMenuId] = useState(null);
  useEffect(() => {
    loadData();
    if (searchParams.get('action') === 'new') {
      setShowNewModal(true);
    }
  }, [searchParams]);

  const loadData = async () => {
    try {
      const [sessionsData, customersData] = await Promise.all([
        api.getSessions(),
        api.getCustomers(),
      ]);
      setSessions(sessionsData);
      setCustomers(customersData);
    } catch (error) {
      console.error('Error loading data:', error);
      showMessage('Error loading data', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleSessionCreated = ({ result, sessionId, scheduled, importRegistryNext, customerId }) => {
    soundSystem.playSuccess();
    setShowNewModal(false);
    setShowDuplicateModal(false);
    setSelectedSession(null);
    loadData();
    if (scheduled) {
      showMessage(`PM scheduled for ${formatScheduledDate(result.session.scheduled_date)}. It opens for work ${SCHEDULE_LEAD_DAYS} days before.`, 'success');
    } else {
      showMessage(`"${result.session?.session_name}" created`, 'success');
    }
    if (importRegistryNext) {
      navigate(`/customer/${customerId}?import=registry${scheduled ? '' : `&next=${sessionId}`}`);
    } else if (!scheduled && sessionId) {
      navigate(result.session?.session_type === 'ii' ? `/ii-session/${sessionId}` : `/session/${sessionId}`);
    }
  };

  const handleDeleteSession = async (sessionId) => {
    const session = sessions.find((s) => s.id === sessionId);
    if (!(await confirmDialog({
      title: 'Delete this session?',
      message: `"${session.session_name}" and all of its cabinets, equipment checks, I/O errors, and notes will be deleted.`,
      confirmLabel: 'Delete session',
      danger: true,
    }))) {
      return;
    }

    try {
      const result = await api.deleteSession(sessionId);
      if (result.success) {
        loadData();
        showMessage('Session deleted successfully', 'success');
      } else {
        showMessage(result.error || 'Error deleting session', 'error');
      }
    } catch (error) {
      showMessage('Error deleting session', 'error');
    }
  };

  const handleCompleteSession = async (sessionId) => {
    const session = sessions.find((s) => s.id === sessionId);
    if (!(await confirmDialog({
      title: 'Complete this session?',
      message: `"${session.session_name}" will be locked and its equipment snapshot saved.`,
      confirmLabel: 'Complete session',
    }))) {
      return;
    }

    try {
      const result = await api.completeSession(sessionId);
      if (result.success) {
        loadData();
        showMessage('Session marked as completed', 'success');
      } else {
        showMessage(result.error || 'Error completing session', 'error');
      }
    } catch (error) {
      showMessage('Error completing session', 'error');
    }
  };

  const handleMakeActive = async (session) => {
    try {
      const result = await api.activateSession(session.id);
      if (result.success) {
        soundSystem.playSuccess();
        loadData();
        showMessage(`"${session.session_name}" is now active`, 'success');
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Could not make the session active', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage(error?.message || 'Could not make the session active', 'error');
    }
  };

  const handleEditSession = async (e) => {
    e.preventDefault();
    const formData = new FormData(e.target);
    const data = Object.fromEntries(formData);
    data.scheduled_date = data.scheduled_date || null;

    try {
      const result = await api.updateSession(selectedSession.id, data);
      if (result.success) {
        soundSystem.playSuccess();
        setShowEditModal(false);
        setSelectedSession(null);
        loadData();
        showMessage('Session updated successfully', 'success');
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Error updating session', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error updating session', 'error');
    }
  };

  const matchesFilters = (session) => {
    const term = searchTerm.toLowerCase();
    const matchesSearch =
      String(session.session_name || '').toLowerCase().includes(term) ||
      String(session.customer_name || '').toLowerCase().includes(term);
    const matchesCustomer =
      !customerFilter || String(session.customer_id) === customerFilter;
    return matchesSearch && matchesCustomer;
  };

  const upcomingSessions = sessions.filter(
    (session) => session.status === 'scheduled' && matchesFilters(session)
  );

  const filteredSessions = sessions.filter((session) => {
    const status = session.status || 'active';
    if (statusFilter) return status === statusFilter && matchesFilters(session);
    return status !== 'scheduled' && matchesFilters(session);
  });

  if (loading) {
    return (
      <Layout>
        <div className="flex h-64 items-center justify-center">
          <div className="spinner h-12 w-12" />
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="page-header">
        <div className="page-header-text">
          <h1 className="page-title">PM Sessions</h1>
          <p className="page-subtitle">Preventive maintenance and field visit sessions</p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            onClick={() => setShowNewModal(true)}
            className="btn btn-primary"
          >
            <Plus className="h-4 w-4" aria-hidden />
            New PM session
          </button>
        </div>
      </div>

      <FlashMessage message={message} onDismiss={dismissMessage} />

      <div className="card mb-6">
        <div className="card-body">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <input
              type="text"
              placeholder="Search sessions…"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="form-input"
            />
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="form-select"
            >
              <option value="">Active and completed</option>
              <option value="active">Active</option>
              <option value="scheduled">Scheduled</option>
              <option value="completed">Completed</option>
            </select>
            <select
              value={customerFilter}
              onChange={(e) => setCustomerFilter(e.target.value)}
              className="form-select"
            >
              <option value="">All customers</option>
              {customers.map((customer) => (
                <option key={customer.id} value={customer.id}>
                  {customer.name}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {!statusFilter && upcomingSessions.length > 0 && (
        <UpcomingSessions
          sessions={upcomingSessions}
          onMakeActive={handleMakeActive}
          showCustomer
          className="mb-6"
        />
      )}

      {/* Sessions Table */}
      <div className="card">
        <div className="card-header">
          <h2 className="text-xl font-semibold text-gray-100">Sessions List</h2>
        </div>
        {/* Portrait tablets: one card per session instead of a sideways-scrolling table. */}
        <ul className="divide-y divide-[var(--border-subtle)] md:hidden">
          {filteredSessions.length === 0 && (
            <li className="px-4 py-10 text-center text-gray-400">No PM sessions found.</li>
          )}
          {filteredSessions.map((session) => {
            const total = session.cabinet_count || 0;
            const done = session.completed_cabinet_count || 0;
            const pct = total ? Math.round((done / total) * 100) : 0;
            return (
              <li key={session.id} className="space-y-2 px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <Link to={`/session/${session.id}`} className="block font-medium text-gray-100">
                      {session.session_name}
                    </Link>
                    <Link to={`/customer/${session.customer_id}`} className="block truncate text-sm text-blue-400">
                      {session.customer_name}
                    </Link>
                  </div>
                  <span className={`badge shrink-0 ${statusBadgeClass(session.status)}`}>
                    {(session.status || 'active').toUpperCase()}
                  </span>
                </div>
                <SessionMetaTags session={session} />
                <div className="flex items-center gap-3 text-xs text-gray-400">
                  <div className="h-1.5 flex-1 rounded-full bg-[var(--surface-inset)]">
                    <div className={`h-1.5 rounded-full ${total && done === total ? 'bg-emerald-500' : 'bg-blue-500'}`} style={{ width: `${pct}%` }} />
                  </div>
                  <span>{done} / {total} cabinets</span>
                </div>
                <div className="flex justify-end">
                  <SessionRowActions
                    session={session}
                    menuOpen={actionsMenuId === `card:${session.id}`}
                    onToggleMenu={() => setActionsMenuId((id) => (id === `card:${session.id}` ? null : `card:${session.id}`))}
                    onCloseMenu={() => setActionsMenuId(null)}
                    onEdit={() => { setSelectedSession(session); setShowEditModal(true); }}
                    onDuplicate={() => {
                      setSelectedSession(session);
                      setShowDuplicateModal(true);
                    }}
                    onComplete={() => handleCompleteSession(session.id)}
                    onDelete={() => handleDeleteSession(session.id)}
                    onMakeActive={() => handleMakeActive(session)}
                  />
                </div>
              </li>
            );
          })}
        </ul>
        <div className="hidden overflow-x-auto md:block">
          <table className="table-dark">
            <thead>
              <tr>
                <th>Session Name</th>
                <th>Customer</th>
                <th>Status</th>
                <th>Cabinets</th>
                <th>Created</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredSessions.length === 0 ? (
                <tr>
                  <td colSpan="6" className="px-6 py-12 text-center text-gray-400">
                    No PM sessions found. Create your first session to get started.
                  </td>
                </tr>
              ) : (
                filteredSessions.map((session) => (
                  <tr key={session.id}>
                    <td>
                      <div className="font-medium text-gray-200">{session.session_name}</div>
                      <SessionMetaTags session={session} />
                    </td>
                    <td>
                      <Link
                        to={`/customer/${session.customer_id}`}
                        className="text-blue-400 hover:text-blue-300 hover:underline"
                      >
                        {session.customer_name}
                      </Link>
                    </td>
                    <td>
                      <span className={`badge ${statusBadgeClass(session.status)}`}>
                        {(session.status || 'ACTIVE').toUpperCase()}
                      </span>
                      {session.status === 'scheduled' && session.scheduled_date && (
                        <div className="mt-1 text-xs text-amber-200/80">
                          {formatScheduledDate(session.scheduled_date)}
                        </div>
                      )}
                    </td>
                    <td>
                      {(() => {
                        const total     = session.cabinet_count || 0;
                        const done      = session.completed_cabinet_count || 0;
                        const completed = session.status === 'completed';
                        if (total === 0) {
                          return (
                            <div className="min-w-[90px]">
                              <div className="flex justify-between text-xs text-gray-400 mb-1">
                                <span>0 / 0</span>
                                <span className={completed ? 'text-green-400' : 'text-gray-500'}>{completed ? '100%' : '—'}</span>
                              </div>
                              <div className="w-full bg-[var(--surface-inset)] rounded-full h-1.5">
                                <div className={`h-1.5 rounded-full ${completed ? 'bg-emerald-500 w-full' : 'w-0'}`} />
                              </div>
                            </div>
                          );
                        }
                        const pct     = Math.round((done / total) * 100);
                        const allDone = done === total;
                        return (
                          <div className="min-w-[90px]">
                            <div className="flex justify-between text-xs text-gray-400 mb-1">
                              <span>{done} / {total}</span>
                              <span className={allDone ? 'text-green-400' : ''}>{pct}%</span>
                            </div>
                            <div className="w-full bg-[var(--surface-inset)] rounded-full h-1.5">
                              <div
                                className={`h-1.5 rounded-full transition-all ${allDone ? 'bg-emerald-500' : 'bg-blue-500'}`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        );
                      })()}
                    </td>
                    <td>{new Date(session.created_at).toLocaleDateString()}</td>
                    <td>
                      <SessionRowActions
                        session={session}
                        menuOpen={actionsMenuId === `row:${session.id}`}
                        onToggleMenu={() =>
                          setActionsMenuId((id) => (id === `row:${session.id}` ? null : `row:${session.id}`))
                        }
                        onCloseMenu={() => setActionsMenuId(null)}
                        onEdit={() => {
                          setSelectedSession(session);
                          setShowEditModal(true);
                        }}
                        onDuplicate={() => {
                          setSelectedSession(session);
                          setShowDuplicateModal(true);
                        }}
                        onComplete={() => handleCompleteSession(session.id)}
                        onDelete={() => handleDeleteSession(session.id)}
                        onMakeActive={() => handleMakeActive(session)}
                      />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {(showNewModal || (showDuplicateModal && selectedSession)) && (
        <NewSessionDialog
          open
          customers={customers}
          customerId={showDuplicateModal ? selectedSession.customer_id : null}
          customerName={showDuplicateModal ? selectedSession.customer_name : ''}
          duplicateFrom={showDuplicateModal ? selectedSession : null}
          onClose={() => {
            setShowNewModal(false);
            setShowDuplicateModal(false);
            setSelectedSession(null);
          }}
          onCreated={handleSessionCreated}
        />
      )}

      {showEditModal && selectedSession && (
        <div className="modal-backdrop">
          <div className="modal-panel max-w-md w-full mx-4">
            <div className="modal-panel-header">
              <h3 className="text-lg font-semibold text-gray-100">Edit PM session</h3>
              <button
                type="button"
                onClick={() => {
                  setShowEditModal(false);
                  setSelectedSession(null);
                }}
                className="btn-icon"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleEditSession}>
              <div className="modal-panel-body space-y-4">
                <div>
                  <label className="form-label">Session name *</label>
                  <input
                    type="text"
                    name="session_name"
                    required
                    defaultValue={selectedSession.session_name}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Status</label>
                  <select name="status" defaultValue={selectedSession.status || 'active'} className="form-select">
                    <option value="scheduled">Scheduled</option>
                    <option value="active">Active</option>
                    <option value="completed">Completed</option>
                  </select>
                </div>
                <div>
                  <label className="form-label">Scheduled date</label>
                  <input
                    type="date"
                    name="scheduled_date"
                    defaultValue={selectedSession.scheduled_date || ''}
                    className="form-input"
                  />
                  <p className="mt-1 text-xs text-gray-400">
                    A scheduled PM opens for work {SCHEDULE_LEAD_DAYS} days before this date. If the date is
                    closer than that, it opens right away.
                  </p>
                </div>
              </div>
              <div className="modal-panel-footer">
                <button
                  type="button"
                  onClick={() => {
                    setShowEditModal(false);
                    setSelectedSession(null);
                  }}
                  className="btn btn-secondary"
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  Save changes
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Layout>
  );
}
