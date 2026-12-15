import { useState, useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CalendarClock, LayoutGrid, List, MapPin, Pencil, Plus, Search, Trash2, Upload, UserPlus, Users } from 'lucide-react';
import Layout from '../components/Layout';
import api from '../services/api';
import soundSystem from '../utils/sounds';
import { useSettings } from '../contexts/SettingsContext';
import { confirmDialog } from '../components/ConfirmDialog';
import { EmptyState, Modal, PageHeader } from '../components/ui';
import { formatScheduledDate, sortByScheduledDate } from '../utils/sessionSchedule';

export default function Customers() {
  const { customersView, setCustomersView } = useSettings();
  const [customers, setCustomers] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState(null);
  const [message, setMessage] = useState(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [sortBy, setSortBy] = useState('activity');
  const [showBulkImportModal, setShowBulkImportModal] = useState(false);

  useEffect(() => {
    loadCustomers();
  }, []);

  const loadCustomers = async () => {
    try {
      const [customersData, sessionsData] = await Promise.all([
        api.getCustomers(),
        api.getSessions(),
      ]);
      setCustomers(customersData);
      setSessions(sessionsData);
    } catch (error) {
      console.error('Error loading customers:', error);
      showMessage('Error loading customers', 'error');
    } finally {
      setLoading(false);
    }
  };

  // Calculate session counts and most recent session for each customer
  const getCustomerStats = (customerId) => {
    const customerSessions = sessions.filter(s => s.customer_id === customerId);
    const sorted = [...customerSessions].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const last = sorted[0] || null;
    const completed = customerSessions
      .filter((s) => s.status === 'completed')
      .sort((a, b) => String(b.completed_at || b.created_at).localeCompare(String(a.completed_at || a.created_at)));
    const scheduled = customerSessions.filter((s) => s.status === 'scheduled').sort(sortByScheduledDate);
    return {
      totalSessions: customerSessions.length,
      activeSessions: customerSessions.filter((s) => (s.status || 'active') === 'active').length,
      lastSession: last,
      lastSessionDate: last ? new Date(last.created_at) : null,
      lastCompleted: completed[0] || null,
      nextScheduled: scheduled[0] || null,
    };
  };

  const showMessage = (text, type = 'info') => {
    setMessage({ text, type });
    setTimeout(() => setMessage(null), 5000);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const formData = new FormData(e.target);
    const data = Object.fromEntries(formData);

    try {
      const result = editingCustomer
        ? await api.updateCustomer(editingCustomer.id, data)
        : await api.createCustomer(data);

      if (result.success) {
        soundSystem.playSuccess();
        setShowModal(false);
        setEditingCustomer(null);
        loadCustomers();
        showMessage(
          editingCustomer ? 'Customer updated successfully' : 'Customer created successfully',
          'success'
        );
        e.target.reset();
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Error saving customer', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error saving customer', 'error');
    }
  };

  const handleDelete = async (customerId) => {
    const customer = customers.find((c) => c.id === customerId);
    const stats = getCustomerStats(customerId);
    
    const warningMessage = stats.totalSessions > 0
      ? `This permanently deletes "${customer.name}" and all ${stats.totalSessions} of its PM sessions and cabinet data. This cannot be undone.`
      : `"${customer.name}" will be deleted.`;

    if (!(await confirmDialog({
      title: 'Delete this customer?',
      message: warningMessage,
      confirmLabel: 'Delete customer',
      danger: true,
    }))) {
      return;
    }

    try {
      const result = await api.deleteCustomer(customerId);
      if (result.success) {
        soundSystem.playSuccess();
        loadCustomers();
        showMessage('Customer deleted successfully', 'success');
      } else {
        soundSystem.playError();
        showMessage(result.error || 'Error deleting customer', 'error');
      }
    } catch (error) {
      soundSystem.playError();
      showMessage('Error deleting customer', 'error');
    }
  };
  
  const navigate = useNavigate();

  // Filter and sort customers
  const filteredCustomers = customers
    .filter((customer) => {
      const search = searchTerm.toLowerCase();
      return (
        customer.name.toLowerCase().includes(search) ||
        (customer.alias && customer.alias.toLowerCase().includes(search)) ||
        (customer.location && customer.location.toLowerCase().includes(search)) ||
        (customer.contact_info && customer.contact_info.toLowerCase().includes(search)) ||
        (customer.contact_person && customer.contact_person.toLowerCase().includes(search)) ||
        (customer.email && customer.email.toLowerCase().includes(search)) ||
        (customer.phone && customer.phone.toLowerCase().includes(search)) ||
        (customer.dongle_id && customer.dongle_id.toLowerCase().includes(search)) ||
        (customer.company_name && customer.company_name.toLowerCase().includes(search)) ||
        (customer.city && customer.city.toLowerCase().includes(search)) ||
        (customer.state && customer.state.toLowerCase().includes(search))
      );
    })
    .sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'location') return (a.location || '').localeCompare(b.location || '');
      if (sortBy === 'sessions') return getCustomerStats(b.id).totalSessions - getCustomerStats(a.id).totalSessions;
      if (sortBy === 'created') return new Date(b.created_at) - new Date(a.created_at);
      if (sortBy === 'activity') {
        const sa = getCustomerStats(a.id);
        const sb = getCustomerStats(b.id);
        const aHas = sa.totalSessions > 0;
        const bHas = sb.totalSessions > 0;
        // Customers with sessions first; within each group sort by most recent session date
        if (aHas !== bHas) return aHas ? -1 : 1;
        if (aHas && bHas) return (sb.lastSessionDate || 0) - (sa.lastSessionDate || 0);
        return a.name.localeCompare(b.name);
      }
      return 0;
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

  const closeCustomerModal = () => {
    setShowModal(false);
    setEditingCustomer(null);
  };

  return (
    <Layout>
      <PageHeader
        title="Customers"
        subtitle={`${customers.length} customer${customers.length === 1 ? '' : 's'} · open one to start or review a PM`}
        actions={(
          <>
            <button type="button" onClick={() => setShowBulkImportModal(true)} className="btn btn-secondary">
              <Upload className="h-4 w-4" aria-hidden />
              Bulk import
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingCustomer(null);
                setShowModal(true);
              }}
              className="btn btn-primary"
            >
              <Plus className="h-4 w-4" aria-hidden />
              Add customer
            </button>
          </>
        )}
      />

      <div className="section-card mb-5 flex flex-wrap items-center gap-2 p-3">
        <div className="relative min-w-[14rem] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500" aria-hidden />
          <input
            type="search"
            placeholder="Search name, alias, SI ID, location, contact…"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="form-input !pl-9"
          />
        </div>
        <select value={sortBy} onChange={(e) => setSortBy(e.target.value)} className="form-select !w-auto" aria-label="Sort customers">
          <option value="activity">Recent PM activity</option>
          <option value="name">Name</option>
          <option value="location">Location</option>
          <option value="sessions">Most sessions</option>
          <option value="created">Newest customer</option>
        </select>
        <div className="inline-flex rounded-lg border border-[var(--border-strong)] bg-[var(--surface-inset)] p-0.5" role="group" aria-label="View">
          {[['cards', LayoutGrid, 'Cards'], ['list', List, 'List']].map(([value, Icon, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setCustomersView(value)}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-md px-3 text-sm font-medium transition-all ${
                customersView === value ? 'bg-blue-600 text-white shadow-sm' : 'text-gray-400 hover:text-gray-200'
              }`}
              aria-pressed={customersView === value}
            >
              <Icon className="h-4 w-4" aria-hidden />
              {label}
            </button>
          ))}
        </div>
        {searchTerm && (
          <span className="w-full text-xs text-gray-400 sm:w-auto">
            {filteredCustomers.length} match{filteredCustomers.length === 1 ? '' : 'es'}
          </span>
        )}
      </div>

      {message && (
        <div className={`alert ${message.type === 'success' ? 'alert-success' : message.type === 'error' ? 'alert-error' : 'alert-info'}`}>
          {message.text}
        </div>
      )}

      {filteredCustomers.length === 0 ? (
        <div className="section-card">
          <EmptyState
            icon={Users}
            title={searchTerm ? 'No customers match your search' : 'No customers yet'}
            message={searchTerm ? 'Try a shorter search, an SI ID, or the plant name.' : 'Add your first customer to start PM sessions.'}
            action={searchTerm
              ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSearchTerm('')}>Clear search</button>
              : <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowModal(true)}>Add customer</button>}
          />
        </div>
      ) : customersView === 'list' ? (
        <div className="section-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="table-dark">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>Location</th>
                  <th>PM status</th>
                  <th>Last PM</th>
                  <th className="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredCustomers.map((customer) => {
                  const stats = getCustomerStats(customer.id);
                  const names = customerNames(customer);
                  return (
                    <tr key={customer.id} className="cursor-pointer" onClick={() => navigate(`/customer/${customer.id}`)}>
                      <td>
                        <div className="font-medium text-gray-100">{names.title}</div>
                        {names.sub && <div className="font-mono text-xs text-gray-500">{names.sub}</div>}
                      </td>
                      <td className="max-w-[14rem] truncate text-gray-400">{customer.location || '—'}</td>
                      <td><StatusChips stats={stats} /></td>
                      <td className="whitespace-nowrap text-gray-400">{stats.lastCompleted ? shortDate(stats.lastCompleted.completed_at || stats.lastCompleted.created_at) : '—'}</td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <RowActions
                          onEdit={() => { setEditingCustomer(customer); setShowModal(true); }}
                          onDelete={() => handleDelete(customer.id)}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {filteredCustomers.map((customer) => {
            const stats = getCustomerStats(customer.id);
            const names = customerNames(customer);
            return (
              <div
                key={customer.id}
                role="link"
                tabIndex={0}
                className="section-card group flex cursor-pointer flex-col p-4 transition-colors hover:border-blue-500/50"
                onClick={() => navigate(`/customer/${customer.id}`)}
                onKeyDown={(e) => { if (e.key === 'Enter') navigate(`/customer/${customer.id}`); }}
              >
                <div className="flex items-start gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-blue-600/15 text-sm font-bold text-blue-200">
                    {initials(names.title)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate font-semibold leading-tight text-white group-hover:text-blue-200" title={names.title}>
                      {names.title}
                    </h3>
                    {names.sub && <div className="truncate font-mono text-xs text-gray-500">{names.sub}</div>}
                    {customer.location && (
                      <div className="mt-1 flex items-center gap-1 truncate text-sm text-gray-400">
                        <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden />
                        <span className="truncate">{customer.location}</span>
                      </div>
                    )}
                  </div>
                </div>

                <div className="mt-3"><StatusChips stats={stats} /></div>

                <div className="mt-3 flex-1 rounded-lg bg-[var(--surface-inset)] px-3 py-2.5 text-sm">
                  {stats.lastCompleted ? (
                    <>
                      <div className="eyebrow">Last PM · {shortDate(stats.lastCompleted.completed_at || stats.lastCompleted.created_at)}</div>
                      <div className="truncate text-gray-200">{stats.lastCompleted.session_name}</div>
                    </>
                  ) : (
                    <div className="text-gray-500">No completed PMs yet</div>
                  )}
                  {stats.nextScheduled && (
                    <div className="mt-1.5 flex items-center gap-1.5 text-xs text-amber-200">
                      <CalendarClock className="h-3.5 w-3.5" aria-hidden />
                      Next PM {formatScheduledDate(stats.nextScheduled.scheduled_date)}
                    </div>
                  )}
                </div>

                <div className="mt-3 flex items-center justify-between gap-2" onClick={(e) => e.stopPropagation()}>
                  <span className="text-xs text-gray-500">{stats.totalSessions} session{stats.totalSessions === 1 ? '' : 's'}</span>
                  <RowActions
                    onEdit={() => { setEditingCustomer(customer); setShowModal(true); }}
                    onDelete={() => handleDelete(customer.id)}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {showModal && (
        <Modal
          title={editingCustomer ? 'Edit customer' : 'New customer'}
          icon={editingCustomer ? Pencil : UserPlus}
          size="md"
          onClose={closeCustomerModal}
          footer={(
            <>
              <button type="button" onClick={closeCustomerModal} className="btn btn-secondary">Cancel</button>
              <button type="submit" form="customer-form" className="btn btn-primary">{editingCustomer ? 'Save changes' : 'Create customer'}</button>
            </>
          )}
        >
          <form id="customer-form" onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="form-label">Customer name / SI ID *</label>
              <input type="text" name="name" required defaultValue={editingCustomer?.name} className="form-input" />
            </div>
            <div>
              <label className="form-label">Alias</label>
              <input type="text" name="alias" defaultValue={editingCustomer?.alias} className="form-input" placeholder="Plant or site name shown on cards and reports" />
            </div>
            <div>
              <label className="form-label">Location</label>
              <input type="text" name="location" defaultValue={editingCustomer?.location} placeholder="e.g. Manufacturing Plant - Chicago" className="form-input" />
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="form-label">Contact person</label>
                <input type="text" name="contact_person" defaultValue={editingCustomer?.contact_person} className="form-input" />
              </div>
              <div>
                <label className="form-label">Phone</label>
                <input type="tel" name="phone" defaultValue={editingCustomer?.phone} className="form-input" />
              </div>
            </div>
            <div>
              <label className="form-label">Email</label>
              <input type="email" name="email" defaultValue={editingCustomer?.email} className="form-input" />
            </div>
            <div>
              <label className="form-label">Contact info</label>
              <textarea name="contact_info" rows="2" defaultValue={editingCustomer?.contact_info} placeholder="General contact information" className="form-textarea" />
            </div>
            <div>
              <label className="form-label">Address</label>
              <textarea name="address" rows="2" defaultValue={editingCustomer?.address} className="form-textarea" />
            </div>
          </form>
        </Modal>
      )}

      {showBulkImportModal && (
        <Modal
          title="Bulk import customers"
          icon={Upload}
          onClose={() => setShowBulkImportModal(false)}
          footer={(
            <>
              <button type="button" onClick={() => setShowBulkImportModal(false)} className="btn btn-secondary">Cancel</button>
              <button type="submit" form="bulk-customer-form" className="btn btn-primary">
                <Upload className="h-4 w-4" aria-hidden />
                Import customers
              </button>
            </>
          )}
        >
          <form
            id="bulk-customer-form"
            onSubmit={async (e) => {
              e.preventDefault();
              const csvData = e.target.csv_data.value;
              const lines = csvData.split('\n').filter((l) => l.trim());
              if (lines.length < 2) {
                showMessage('CSV must have header and at least one row', 'error');
                return;
              }
              const rows = lines
                .slice(1)
                .map((line) => {
                  const [name, location, contact_info] = line.split(',').map((v) => v.trim());
                  return { name, location: location || '', contact_info: contact_info || '' };
                })
                .filter((c) => c.name);
              try {
                showMessage(`Importing ${rows.length} customers...`, 'info');
                let successCount = 0;
                for (const row of rows) {
                  const result = await api.createCustomer(row);
                  if (result.success) successCount++;
                }
                setShowBulkImportModal(false);
                loadCustomers();
                soundSystem.playSuccess();
                showMessage(`Successfully imported ${successCount} customers`, 'success');
              } catch {
                soundSystem.playError();
                showMessage('Error importing customers', 'error');
              }
            }}
          >
            <label className="form-label">CSV data</label>
            <textarea
              name="csv_data"
              rows="12"
              placeholder="Name,Location,Contact Info&#10;Company A,Building 1,John Doe - 555-1234&#10;Company B,Building 2,Jane Smith - 555-5678"
              className="form-textarea font-mono text-sm"
            />
            <p className="mt-2 text-sm text-gray-400">Format: Name,Location,Contact Info (one per line, header row required).</p>
          </form>
        </Modal>
      )}
    </Layout>
  );
}

function customerNames(customer) {
  const title = customer.alias || customer.company_name || customer.name;
  const ids = [customer.name !== title ? customer.name : null, customer.dongle_id && customer.dongle_id !== customer.name ? `SI ${customer.dongle_id}` : null]
    .filter(Boolean);
  return { title, sub: ids.join(' · ') };
}

function initials(name) {
  const words = String(name || '').replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
}

function shortDate(value) {
  if (!value) return '';
  const d = new Date(String(value).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/** Months since the last completed PM: green under 6, amber to 12, red after. */
function pmAgeChip(lastCompleted) {
  if (!lastCompleted) return null;
  const d = new Date(String(lastCompleted.completed_at || lastCompleted.created_at).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return null;
  const months = Math.max(0, Math.floor((Date.now() - d.getTime()) / (30.44 * 86400000)));
  const label = months < 1 ? 'PM this month' : months < 12 ? `PM ${months} mo ago` : `PM ${Math.floor(months / 12)} yr+ ago`;
  const cls = months < 6 ? 'badge-green' : months < 12 ? 'badge-yellow' : 'badge-red';
  return <span className={`badge ${cls}`}>{label}</span>;
}

function StatusChips({ stats }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {stats.activeSessions > 0 && <span className="badge badge-blue">{stats.activeSessions} in progress</span>}
      {stats.nextScheduled && <span className="badge badge-yellow">Scheduled</span>}
      {pmAgeChip(stats.lastCompleted) || (stats.totalSessions === 0 && <span className="badge badge-gray">No PMs yet</span>)}
    </div>
  );
}

function RowActions({ onEdit, onDelete }) {
  return (
    <div className="row-actions justify-end">
      <button type="button" className="btn-icon" title="Edit customer" aria-label="Edit customer" onClick={onEdit}>
        <Pencil className="h-4 w-4" aria-hidden />
      </button>
      <button type="button" className="btn-icon hover:!border-red-500/60 hover:!text-red-300" title="Delete customer" aria-label="Delete customer" onClick={onDelete}>
        <Trash2 className="h-4 w-4" aria-hidden />
      </button>
    </div>
  );
}
