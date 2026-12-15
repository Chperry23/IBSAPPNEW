import { useEffect, useMemo, useState } from 'react';
import { Plus, UserRound, X } from 'lucide-react';
import api from '../services/api';

const TYPE_NEW = '__type_new__';

/** Read sessions.prepared_by (JSON array, or older free text). */
export function parsePreparedBy(value) {
  if (Array.isArray(value)) return value;
  const text = String(value || '').trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const list = JSON.parse(text);
      if (Array.isArray(list)) return list.map((n) => String(n).trim()).filter(Boolean);
    } catch {
      /* fall through */
    }
  }
  return text.split(/\s*(?:&|,|;)\s*/).filter(Boolean);
}

/**
 * Technicians printed as "Prepared by" on the PM report. Pick from the crew
 * list (and anyone already used on a PM), or type a new name.
 */
export default function PreparedByPicker({ sessionId, value, onSaved, showMessage }) {
  const people = useMemo(() => parsePreparedBy(value), [value]);
  const [suggestions, setSuggestions] = useState([]);
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    api.getPeopleSuggestions()
      .then((res) => { if (alive) setSuggestions(res.people || []); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const taken = new Set(people.map((p) => p.toLowerCase()));
  const options = suggestions.filter((s) => !taken.has(s.name.toLowerCase()));

  const save = async (next) => {
    setSaving(true);
    try {
      const res = await api.saveSessionPreparedBy(sessionId, next);
      if (!res.success) throw new Error(res.error || 'Could not save');
      onSaved?.(res.people);
      setSuggestions((prev) => {
        const known = new Set(prev.map((p) => p.name.toLowerCase()));
        const added = res.people.filter((p) => !known.has(p.toLowerCase())).map((name) => ({ name, title: '' }));
        return added.length ? [...prev, ...added].sort((a, b) => a.name.localeCompare(b.name)) : prev;
      });
    } catch (err) {
      showMessage?.(`Prepared by not saved: ${err.message || 'try again'}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const add = (name) => {
    const clean = String(name || '').replace(/\s+/g, ' ').trim();
    if (!clean || taken.has(clean.toLowerCase())) return;
    save([...people, clean]);
  };

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface)] px-3 py-2">
      <span className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-gray-400">
        <UserRound className="h-4 w-4" aria-hidden />
        Prepared by
      </span>
      {people.length === 0 && <span className="text-sm text-gray-500">No one selected yet</span>}
      {people.map((name) => (
        <span
          key={name}
          className="inline-flex min-h-9 items-center gap-1 rounded-full border border-blue-500/40 bg-blue-600/15 pl-3 pr-1 text-sm text-blue-100"
        >
          {name}
          <button
            type="button"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full text-blue-200 hover:bg-blue-500/25 disabled:opacity-50"
            onClick={() => save(people.filter((p) => p !== name))}
            disabled={saving}
            aria-label={`Remove ${name}`}
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </span>
      ))}
      {typing ? (
        <form
          className="flex min-w-[14rem] flex-1 items-center gap-2 sm:flex-none"
          onSubmit={(e) => {
            e.preventDefault();
            add(draft);
            setDraft('');
            setTyping(false);
          }}
        >
          <input
            type="text"
            className="form-input min-h-10 flex-1 !py-1.5"
            placeholder="First and last name"
            value={draft}
            maxLength={80}
            onChange={(e) => setDraft(e.target.value)}
            disabled={saving}
            autoFocus
          />
          <button type="submit" className="btn btn-primary btn-sm min-h-10" disabled={saving || !draft.trim()}>
            <Plus className="h-4 w-4" aria-hidden />
            Add
          </button>
          <button type="button" className="btn btn-secondary btn-sm min-h-10" onClick={() => { setDraft(''); setTyping(false); }}>
            Cancel
          </button>
        </form>
      ) : (
        <select
          className="form-input min-h-10 w-auto max-w-full !py-1.5"
          value=""
          disabled={saving}
          aria-label="Add a person"
          onChange={(e) => {
            if (e.target.value === TYPE_NEW) setTyping(true);
            else add(e.target.value);
          }}
        >
          <option value="">+ Add person…</option>
          {options.map((p) => (
            <option key={p.name} value={p.name}>
              {p.title ? `${p.name} — ${p.title}` : p.name}
            </option>
          ))}
          <option value={TYPE_NEW}>Someone else (type a name)…</option>
        </select>
      )}
    </div>
  );
}
