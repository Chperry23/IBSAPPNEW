import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  Box,
  CalendarClock,
  CheckCircle2,
  ClipboardCopy,
  ClipboardPlus,
  Cpu,
  Database,
  FilePlus2,
  ListChecks,
  UserRound,
} from 'lucide-react';
import api from '../services/api';
import { Modal } from './ui';
import SessionNodeScopePicker from './SessionNodeScopePicker';
import { formatSessionNameWithLabel, siteLabelFromName } from '../utils/sessionName';
import {
  SCHEDULE_LEAD_DAYS,
  daysUntil,
  formatScheduledDate,
  localDateString,
  willBeScheduled,
} from '../utils/sessionSchedule';
import { parsePreparedBy } from './PreparedByPicker';

function shortDate(value) {
  if (!value) return '';
  const d = new Date(String(value).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function plural(n, word, many = `${word}s`) {
  return `${n} ${n === 1 ? word : many}`;
}

function namesPreview(names, max = 4) {
  return names.length > max ? `${names.slice(0, max).join(', ')}, +${names.length - max} more` : names.join(', ');
}

function Section({ step, title, children }) {
  return (
    <section className="space-y-3">
      <div className="flex items-center gap-2.5">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-blue-600/20 text-xs font-bold text-blue-200">
          {step}
        </span>
        <h3 className="text-sm font-semibold uppercase tracking-wide text-gray-300">{title}</h3>
      </div>
      <div className="space-y-3 pl-0 sm:pl-8">{children}</div>
    </section>
  );
}

function ChoiceCard({ checked, onChange, icon: Icon, title, detail, type = 'checkbox', disabled = false, name }) {
  return (
    <label className={`choice-card ${checked ? 'choice-card-on' : ''} ${disabled ? 'choice-card-disabled' : ''}`}>
      <input
        type={type}
        name={name}
        className={type === 'checkbox' ? 'touch-check mt-0.5 accent-blue-500' : 'mt-1 h-5 w-5 accent-blue-500'}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      {Icon && <Icon className="mt-0.5 h-5 w-5 shrink-0 text-blue-300" aria-hidden />}
      <span className="min-w-0">
        <span className="block font-medium text-gray-100">{title}</span>
        {detail && <span className="mt-0.5 block text-sm text-gray-400">{detail}</span>}
      </span>
    </label>
  );
}

/**
 * New PM / I&I session, optionally starting from a previous PM, and the
 * Duplicate flow (same dialog with the source session fixed).
 *
 * onCreated({ result, sessionId, scheduled, importRegistryNext, customerId })
 */
export default function NewSessionDialog({
  open,
  onClose,
  onCreated,
  customerId: fixedCustomerId = null,
  customerName = '',
  customers = [],
  duplicateFrom = null,
  defaultType = 'pm',
  onViewNotes,
}) {
  const isDuplicate = Boolean(duplicateFrom);
  const [customerId, setCustomerId] = useState(fixedCustomerId || duplicateFrom?.customer_id || '');
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerListOpen, setCustomerListOpen] = useState(false);
  const [type, setType] = useState(duplicateFrom?.session_type || defaultType);
  const [label, setLabel] = useState(duplicateFrom ? siteLabelFromName(duplicateFrom.session_name) : '');
  const [labelTouched, setLabelTouched] = useState(isDuplicate);
  const [date, setDate] = useState(() => localDateString());
  const [options, setOptions] = useState(null);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [startMode, setStartMode] = useState('previous');
  const [sourceId, setSourceId] = useState(duplicateFrom?.id || '');
  const [copyCabinets, setCopyCabinets] = useState(true);
  const [copyEquipment, setCopyEquipment] = useState(true);
  const [copyPeople, setCopyPeople] = useState(false);
  const [importNext, setImportNext] = useState(false);
  const [nodeScope, setNodeScope] = useState('all');
  const [nodeIds, setNodeIds] = useState([]);
  const [notesCount, setNotesCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isPm = type !== 'ii';

  useEffect(() => {
    if (!open || !customerId) {
      setOptions(null);
      setNotesCount(0);
      return undefined;
    }
    let alive = true;
    setOptionsLoading(true);
    Promise.all([
      api.request(`/api/customers/${customerId}/pm-start-options`).catch(() => null),
      api.getCustomerNotes(customerId).catch(() => []),
    ]).then(([opts, notes]) => {
      if (!alive) return;
      setOptions(opts);
      setNotesCount(Array.isArray(notes) ? notes.length : 0);
      if (!isDuplicate) {
        const first = opts?.sessions?.[0];
        setSourceId(first ? first.id : '');
        setStartMode(first ? 'previous' : 'blank');
      }
    }).finally(() => {
      if (alive) setOptionsLoading(false);
    });
    return () => { alive = false; };
  }, [open, customerId, isDuplicate]);

  const sessions = useMemo(() => options?.sessions || [], [options]);
  const source = useMemo(() => {
    if (isDuplicate) return sessions.find((s) => s.id === duplicateFrom.id) || duplicateFrom;
    return sessions.find((s) => s.id === sourceId) || null;
  }, [isDuplicate, duplicateFrom, sessions, sourceId]);

  // Starting from a PM suggests its site label until the user types one.
  useEffect(() => {
    if (!labelTouched && source && startMode === 'previous') setLabel(siteLabelFromName(source.session_name));
    if (!labelTouched && startMode === 'blank') setLabel('');
  }, [source, startMode, labelTouched]);

  const usingSource = isPm && startMode === 'previous' && Boolean(source);
  const sourcePeople = parsePreparedBy(source?.prepared_by);
  const showScopePicker = !usingSource || !copyEquipment;
  const sessionName = formatSessionNameWithLabel(label, type, date);
  const scheduled = willBeScheduled(date);
  const registry = options?.registry;
  const sourceDate = source ? (source.completed_at || source.created_at) : null;
  // Only a recorded import date says anything about "before/after"; the fallback date moves with any edit.
  const registryAfterSource = Boolean(registry?.importedAt && sourceDate && usingSource && String(registry.importedAt) > String(sourceDate));
  const registryBeforeSource = Boolean(registry?.importedAt && sourceDate && usingSource && !registryAfterSource);
  const showRegistryDiff = usingSource && copyCabinets && Number(source?.cabinet_count) > 0 && Array.isArray(source?.registry_new);
  const registryNew = showRegistryDiff ? source.registry_new : [];
  const registryGone = showRegistryDiff ? source.registry_gone || [] : [];
  const selectedCustomerName =
    customerName ||
    customers.find((c) => String(c.id) === String(customerId))?.name ||
    duplicateFrom?.customer_name ||
    '';

  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    return customers
      .filter((c) => !q || String(c.name || '').toLowerCase().includes(q) || String(c.alias || '').toLowerCase().includes(q))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .slice(0, 60);
  }, [customers, customerSearch]);

  const submit = async () => {
    setError('');
    if (!customerId) return setError('Choose a customer.');
    if (!date) return setError('Pick a date.');
    if (showScopePicker && nodeScope === 'selected' && nodeIds.length === 0) {
      return setError('Select at least one node, or include all nodes.');
    }
    const scheduledDate = (daysUntil(date) ?? 0) > 0 ? date : undefined;
    const scope = showScopePicker
      ? { node_scope: nodeScope, node_ids: nodeScope === 'selected' ? nodeIds : undefined }
      : { node_scope: 'all' };
    setBusy(true);
    try {
      let result;
      if (isDuplicate) {
        result = await api.duplicateSession(duplicateFrom.id, {
          session_name: sessionName,
          scheduled_date: scheduledDate,
          cabinets: copyCabinets,
          equipment: copyEquipment,
          prepared_by: copyPeople,
          ...scope,
        });
      } else {
        result = await api.createSession({
          customer_id: customerId,
          session_type: type,
          session_name: sessionName,
          scheduled_date: scheduledDate,
          ...scope,
          start_from: usingSource
            ? { session_id: source.id, cabinets: copyCabinets, equipment: copyEquipment, prepared_by: copyPeople }
            : undefined,
        });
      }
      if (!result?.success) throw new Error(result?.error || 'Could not create the session');
      onCreated?.({
        result,
        sessionId: result.session?.id,
        scheduled: result.session?.status === 'scheduled',
        importRegistryNext: isPm && importNext,
        customerId,
      });
    } catch (err) {
      setError(err.message || 'Could not create the session');
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  const title = isDuplicate ? 'Duplicate session' : isPm ? 'New PM' : 'New I&I session';
  const submitLabel = busy
    ? 'Creating…'
    : scheduled
      ? 'Schedule PM'
      : isDuplicate
        ? 'Create duplicate'
        : isPm
          ? 'Create PM'
          : 'Create session';

  return (
    <Modal
      title={title}
      subtitle={selectedCustomerName || (isDuplicate ? duplicateFrom.session_name : 'Choose a customer to start')}
      icon={isDuplicate ? ClipboardCopy : ClipboardPlus}
      onClose={onClose}
      busy={busy}
      size="lg"
      footer={(
        <>
          {error && (
            <p role="alert" className="mr-auto flex items-center gap-2 text-sm text-red-300">
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
              {error}
            </p>
          )}
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary min-w-[9rem]" onClick={submit} disabled={busy || !customerId}>
            {submitLabel}
          </button>
        </>
      )}
    >
      <div className="space-y-7">
        <Section step={1} title="Details">
          {!fixedCustomerId && !isDuplicate && (
            <div className="relative">
              <label className="form-label" htmlFor="new-session-customer">Customer</label>
              <input
                id="new-session-customer"
                type="search"
                className="form-input"
                placeholder="Search customers…"
                autoComplete="off"
                value={customerId && !customerListOpen ? selectedCustomerName : customerSearch}
                onFocus={() => { setCustomerListOpen(true); setCustomerSearch(''); }}
                onBlur={() => setTimeout(() => setCustomerListOpen(false), 150)}
                onChange={(e) => { setCustomerSearch(e.target.value); setCustomerListOpen(true); }}
              />
              {customerListOpen && (
                <div className="absolute z-20 mt-1 max-h-60 w-full overflow-y-auto rounded-lg border border-[var(--border-strong)] bg-[var(--surface-elevated)] py-1 shadow-xl shadow-black/50">
                  {filteredCustomers.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="flex min-h-11 w-full items-center justify-between gap-3 px-4 text-left text-sm text-gray-200 hover:bg-blue-600 hover:text-white"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setCustomerId(String(c.id));
                        setCustomerListOpen(false);
                        setNodeScope('all');
                        setNodeIds([]);
                        setLabelTouched(false);
                      }}
                    >
                      <span className="truncate">{c.name}</span>
                      {c.alias && <span className="truncate text-xs opacity-70">{c.alias}</span>}
                    </button>
                  ))}
                  {filteredCustomers.length === 0 && <div className="px-4 py-3 text-sm text-gray-400">No customers found</div>}
                </div>
              )}
            </div>
          )}

          {!isDuplicate && (
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Session type">
              {[['pm', 'PM', 'Preventive maintenance'], ['ii', 'I&I', 'Installation & integration']].map(([value, short, long]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={type === value}
                  onClick={() => setType(value)}
                  className={`choice-card !items-center ${type === value ? 'choice-card-on' : ''}`}
                >
                  <span className="text-base font-bold text-white">{short}</span>
                  <span className="text-sm text-gray-400">{long}</span>
                </button>
              ))}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_11rem]">
            <div>
              <label className="form-label" htmlFor="new-session-label">Site / area label</label>
              <input
                id="new-session-label"
                type="text"
                className="form-input"
                placeholder="e.g. Sherwood Area 1"
                value={label}
                autoComplete="off"
                onChange={(e) => { setLabel(e.target.value); setLabelTouched(true); }}
              />
            </div>
            <div>
              <label className="form-label" htmlFor="new-session-date">Date</label>
              <input
                id="new-session-date"
                type="date"
                className="form-input"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-[var(--surface-inset)] px-3 py-2.5 text-sm">
            <span className="eyebrow">Name</span>
            <span className="font-medium text-gray-100">{sessionName || '—'}</span>
          </div>

          {scheduled ? (
            <p className="flex items-start gap-2 rounded-lg border border-amber-600/40 bg-amber-950/30 px-3 py-2.5 text-sm text-amber-100">
              <CalendarClock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>
                This will be <strong>scheduled</strong>. It opens for work {SCHEDULE_LEAD_DAYS} days before{' '}
                {formatScheduledDate(date)}, or sooner with Make active.
              </span>
            </p>
          ) : null}

          {notesCount > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-600/40 bg-amber-950/30 px-3 py-2.5 text-sm text-amber-100">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" aria-hidden />
              <span className="flex-1">
                Check the {plural(notesCount, 'site note')} (access, hazards, contacts) before starting.
              </span>
              {onViewNotes ? (
                <button type="button" className="font-medium text-amber-300 underline" onClick={onViewNotes}>View notes</button>
              ) : (
                <Link to={`/customer/${customerId}?tab=notes`} className="font-medium text-amber-300 underline" target="_blank" rel="noreferrer">
                  View notes
                </Link>
              )}
            </div>
          )}
        </Section>

        {isPm && customerId && (
          <Section step={2} title={isDuplicate ? 'Copy from' : 'Start from'}>
            {optionsLoading && <p className="text-sm text-gray-400">Looking up previous PMs…</p>}
            {!optionsLoading && !isDuplicate && sessions.length === 0 && (
              <p className="rounded-lg bg-[var(--surface-inset)] px-3 py-2.5 text-sm text-gray-300">
                This is the first PM for this customer. It starts with the full system registry.
              </p>
            )}
            {!optionsLoading && (isDuplicate || sessions.length > 0) && (
              <>
                {!isDuplicate && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <ChoiceCard
                      type="radio"
                      name="start-mode"
                      checked={startMode === 'previous'}
                      onChange={() => setStartMode('previous')}
                      icon={ClipboardCopy}
                      title="A previous PM"
                      detail="Bring over cabinets and the equipment list"
                    />
                    <ChoiceCard
                      type="radio"
                      name="start-mode"
                      checked={startMode === 'blank'}
                      onChange={() => setStartMode('blank')}
                      icon={FilePlus2}
                      title="Blank PM"
                      detail="No cabinets; equipment from the registry"
                    />
                  </div>
                )}

                {startMode === 'previous' && source && (
                  <>
                    {!isDuplicate && (
                      <div>
                        <label className="form-label" htmlFor="new-session-source">Previous PM</label>
                        <select
                          id="new-session-source"
                          className="form-select"
                          value={sourceId}
                          onChange={(e) => setSourceId(e.target.value)}
                        >
                          {sessions.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.session_name}
                              {s.status !== 'completed' ? ` (${s.status})` : ''}
                              {` · ${plural(s.cabinet_count || 0, 'cabinet')}`}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div className="eyebrow pt-1">Bring over</div>
                    <div className="grid grid-cols-1 gap-2">
                      <ChoiceCard
                        checked={copyCabinets}
                        onChange={setCopyCabinets}
                        icon={Box}
                        title="Cabinets, racks, and locations"
                        detail={source.cabinet_count != null
                          ? `${plural(source.cabinet_count, 'cabinet')}${source.rack_count ? ` (${plural(source.rack_count, 'rack')})` : ''}, ${plural(source.location_count || 0, 'location')}, with controller, workstation, and switch assignments`
                          : 'With controller, workstation, and switch assignments'}
                      />
                      <ChoiceCard
                        checked={copyEquipment}
                        onChange={setCopyEquipment}
                        icon={ListChecks}
                        title="Same equipment list"
                        detail={source.excluded_count
                          ? `Leaves off the ${plural(source.excluded_count, 'node')} that were taken off that PM`
                          : 'Every node from the registry, as last time'}
                      />
                      <ChoiceCard
                        checked={copyPeople}
                        onChange={setCopyPeople}
                        disabled={sourcePeople.length === 0}
                        icon={UserRound}
                        title="Same Prepared by"
                        detail={sourcePeople.length ? sourcePeople.join(', ') : 'No one was listed on that PM'}
                      />
                    </div>
                    <p className="text-xs text-gray-400">
                      Readings, equipment checks, I/O errors, and notes always start fresh. Checklist items reset to Pass.
                    </p>
                  </>
                )}
              </>
            )}

            {showScopePicker && (
              <div className="rounded-lg border border-[var(--border-subtle)] p-3">
                <SessionNodeScopePicker
                  customerId={customerId}
                  mode={nodeScope}
                  onModeChange={setNodeScope}
                  selectedIds={nodeIds}
                  onSelectedIdsChange={setNodeIds}
                  hint=""
                />
              </div>
            )}
          </Section>
        )}

        {!isPm && customerId && (
          <Section step={2} title="Equipment">
            <SessionNodeScopePicker
              customerId={customerId}
              mode={nodeScope}
              onModeChange={setNodeScope}
              selectedIds={nodeIds}
              onSelectedIdsChange={setNodeIds}
              hint=""
            />
          </Section>
        )}

        {isPm && customerId && registry && (
          <Section step={3} title="System registry">
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-inset)] p-4">
              <div className="flex flex-wrap items-start gap-3">
                <Database className="mt-0.5 h-5 w-5 shrink-0 text-blue-300" aria-hidden />
                <div className="min-w-0 flex-1 text-sm">
                  {registry.total > 0 ? (
                    <>
                      <p className="font-medium text-gray-100">
                        {plural(registry.controllers, 'controller')}, {plural(registry.ciocs, 'CIOC')},{' '}
                        {plural(registry.workstations, 'workstation')}, {plural(registry.switches, 'switch', 'switches')}
                      </p>
                      <p className="mt-0.5 text-gray-400">
                        {registry.importedAt
                          ? `Imported ${shortDate(registry.importedAt)}`
                          : registry.lastUpdated ? `Last changed ${shortDate(registry.lastUpdated)}` : 'Import date unknown'}
                        {registryAfterSource ? ' — after the PM you are starting from.' : registryBeforeSource ? ' — before the PM you are starting from.' : '.'}
                      </p>
                    </>
                  ) : (
                    <p className="text-gray-300">No system registry yet. Import one to load controllers, workstations, and switches.</p>
                  )}
                </div>
              </div>

              {showRegistryDiff && (registryNew.length > 0 || registryGone.length > 0) && (
                <div className="mt-3 space-y-2 border-t border-[var(--border-subtle)] pt-3 text-sm">
                  {registryNew.length > 0 && (
                    <p className="text-sky-100">
                      <strong>{plural(registryNew.length, 'controller')}</strong> in the registry {registryNew.length === 1 ? 'was' : 'were'} not in a cabinet on that PM
                      {' '}({namesPreview(registryNew)}). {registryNew.length === 1 ? 'It' : 'They'} will be listed on the new PM so you can place {registryNew.length === 1 ? 'it' : 'them'}.
                    </p>
                  )}
                  {registryGone.length > 0 && (
                    <p className="text-amber-100">
                      <strong>{plural(registryGone.length, 'controller')}</strong> in that PM&apos;s cabinets {registryGone.length === 1 ? 'is' : 'are'} no longer in the registry
                      {' '}({namesPreview(registryGone)}). Check whether {registryGone.length === 1 ? 'it was' : 'they were'} removed or renamed.
                    </p>
                  )}
                </div>
              )}
              {showRegistryDiff && registryNew.length === 0 && registryGone.length === 0 && registry.total > 0 && (
                <p className="mt-3 border-t border-[var(--border-subtle)] pt-3 text-sm text-emerald-200">
                  Every registry controller is already in a cabinet on that PM.
                </p>
              )}

              <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Registry for this PM">
                <ChoiceCard
                  type="radio"
                  name="registry-choice"
                  checked={!importNext}
                  onChange={() => setImportNext(false)}
                  icon={CheckCircle2}
                  title={registry.total > 0 ? 'Registry is up to date' : 'Skip for now'}
                  detail={registry.total > 0 ? 'Already imported for this visit; use it as is' : 'Import later from the customer page'}
                />
                <ChoiceCard
                  type="radio"
                  name="registry-choice"
                  checked={importNext}
                  onChange={() => setImportNext(true)}
                  icon={Cpu}
                  title="Import a new registry next"
                  detail="Opens the import after the PM is created; matching controllers stay in their cabinets"
                />
              </div>
            </div>
          </Section>
        )}
      </div>
    </Modal>
  );
}
