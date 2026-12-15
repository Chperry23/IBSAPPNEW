/**
 * "Prepared by" people on a PM session. Stored on sessions.prepared_by as a
 * JSON array of names so it syncs with the session row.
 */

const DEFAULT_ROSTER = require('../config/technicians');

const MAX_PEOPLE = 20;
const MAX_NAME = 80;

function cleanName(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
}

/** Unique names (case-insensitive), first spelling wins. */
function normalizePeople(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const name = cleanName(raw);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= MAX_PEOPLE) break;
  }
  return out;
}

/** Split free text like "Dunae Jackson & Hunter Perry" into names. */
function splitNames(text) {
  return String(text || '').split(/\s*(?:&|,|;|\/|\+|\band\b)\s*/i);
}

/** Read sessions.prepared_by: a JSON array, or older free text. */
function parsePeople(value) {
  if (Array.isArray(value)) return normalizePeople(value);
  const text = String(value == null ? '' : value).trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      return normalizePeople(JSON.parse(text));
    } catch (_) { /* fall through to free text */ }
  }
  return normalizePeople(splitNames(text));
}

/** Unique names, with near-miss spellings replaced by the roster spelling. */
function canonicalPeople(list, roster = DEFAULT_ROSTER) {
  return normalizePeople((Array.isArray(list) ? list : []).map((name) => matchRoster(name, roster)?.name || name));
}

function serializePeople(list) {
  const people = normalizePeople(list);
  return people.length ? JSON.stringify(people) : null;
}

/** "cameron.timko" -> "Cameron Timko". Shared logins like "admin" are not people. */
function displayNameFromUsername(username) {
  const raw = String(username || '').trim();
  if (!raw || /^(admin|administrator|user|tablet|test)$/i.test(raw)) return '';
  const local = raw.includes('@') ? raw.split('@')[0] : raw;
  return local
    .split(/[._\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = above;
    }
  }
  return prev[b.length];
}

/** Roster entry a typed name refers to, allowing small typos ("Dunae" for "Duane"). */
function matchRoster(name, roster) {
  const key = cleanName(name).toLowerCase();
  if (!key) return null;
  let best = null;
  for (const person of roster) {
    const target = person.name.toLowerCase();
    if (target === key) return person;
    const sameLast = target.split(' ').pop() === key.split(' ').pop();
    if (sameLast && editDistance(target, key) <= 2 && !best) best = person;
  }
  return best;
}

/**
 * People to offer in the picker: the roster (with titles), then anyone else
 * already on a PM, then local logins. Returns [{ name, title }].
 */
async function collectPeopleSuggestions(db, roster = DEFAULT_ROSTER) {
  const all = async (sql) => {
    try {
      return await db.prepare(sql).all([]);
    } catch (_) {
      return [];
    }
  };
  const sessions = await all(`
    SELECT prepared_by, ii_performed_by FROM sessions
    WHERE COALESCE(deleted, 0) = 0
      AND (COALESCE(prepared_by, '') <> '' OR COALESCE(ii_performed_by, '') <> '')
    ORDER BY COALESCE(updated_at, created_at) DESC
  `);
  const users = await all('SELECT username FROM users ORDER BY id');

  const names = [];
  for (const row of sessions) {
    names.push(...parsePeople(row.prepared_by));
    names.push(...splitNames(row.ii_performed_by));
  }
  for (const row of users) names.push(displayNameFromUsername(row.username));

  const seen = new Set();
  const out = [];
  const add = (name, title = '') => {
    const key = name.toLowerCase();
    if (!name || seen.has(key)) return;
    seen.add(key);
    out.push({ name, title });
  };
  for (const person of roster) add(cleanName(person.name), person.title || '');
  for (const raw of names) {
    const name = cleanName(raw);
    if (name && !matchRoster(name, roster)) add(name);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = {
  normalizePeople,
  canonicalPeople,
  parsePeople,
  serializePeople,
  displayNameFromUsername,
  matchRoster,
  collectPeopleSuggestions,
};
