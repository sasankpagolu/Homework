// IndexedDB layer. Every read and write in the app goes through here and
// never touches the network -- that is what makes the app open instantly with
// the Mac asleep. sync.js is the only thing that reconciles with the server.

const DB_NAME = 'homework';
// v2 re-keyed notes from day to day+chore. The store is recreated rather than
// migrated: notes re-download from the server on the next sync anyway.
const DB_VERSION = 2;

// IndexedDB can't index booleans, so `dirty` is 0/1 and we query the index by
// the number 1 to find everything waiting to be pushed.
const DIRTY = 1;
const CLEAN = 0;

let _db = null;

function open() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains('people')) {
        db.createObjectStore('people', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('categories')) {
        db.createObjectStore('categories', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('claims')) {
        // Composite natural key flattened to a string; simpler to reason about
        // than an array keyPath and it matches the server's primary key.
        const s = db.createObjectStore('claims', { keyPath: 'key' });
        s.createIndex('dirty', 'dirty');
        s.createIndex('day', 'day');
      }
      if (db.objectStoreNames.contains('notes') && event.oldVersion < 2) {
        db.deleteObjectStore('notes');   // old keyPath was 'day'
      }
      if (!db.objectStoreNames.contains('notes')) {
        const s = db.createObjectStore('notes', { keyPath: 'key' });
        s.createIndex('dirty', 'dirty');
        s.createIndex('day', 'day');
        s.createIndex('category_id', 'category_id');
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'k' });
      }
      // Re-pull everything, since the recreated notes store starts empty.
      if (event.oldVersion > 0 && event.oldVersion < 2) {
        req.transaction.objectStore('meta').put({ k: 'cursor', v: 0 });
      }
    };
    req.onsuccess = () => {
      _db = req.result;
      _db.onversionchange = () => { _db.close(); _db = null; };
      resolve(_db);
    };
    req.onerror = () => reject(req.error);
  });
}

function tx(stores, mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let out;
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('transaction aborted'));
    out = fn(stores.length === 1 ? t.objectStore(stores[0]) : t);
    // A value returned synchronously wins; a request is unwrapped on complete.
    if (out && typeof out.onsuccess !== 'undefined') {
      const req = out;
      req.onsuccess = () => { out = req.result; };
    }
  }));
}

function all(store) {
  return tx([store], 'readonly', (s) => s.getAll());
}

function claimKey(day, categoryId, personId) {
  return `${day}|${categoryId}|${personId}`;
}

// --- reads -----------------------------------------------------------------

export const db = {
  open,
  claimKey,

  people: () => all('people').then((r) => r.sort((a, b) => a.sort_order - b.sort_order)),

  categories: () => all('categories').then((r) => r
    .filter((c) => c.active !== 0)
    .sort((a, b) => a.sort_order - b.sort_order)),

  allCategories: () => all('categories')
    .then((r) => r.sort((a, b) => a.sort_order - b.sort_order)),

  /** Claims for one day, as a Set of "categoryId|personId" that are checked. */
  claimsForDay(day) {
    return tx(['claims'], 'readonly', (s) => s.index('day').getAll(day))
      .then((rows) => {
        const set = new Set();
        for (const r of rows) if (r.checked) set.add(`${r.category_id}|${r.person_id}`);
        return set;
      });
  },

  /** Every checked claim in [from, to] inclusive. Dates are YYYY-MM-DD so
   *  lexicographic range === chronological range. */
  claimsBetween(from, to) {
    return tx(['claims'], 'readonly', (s) =>
      s.index('day').getAll(IDBKeyRange.bound(from, to)))
      .then((rows) => rows.filter((r) => r.checked));
  },

  /** Each person's own note for one chore on one day, keyed by person id. */
  notesForDayCategory(day, categoryId) {
    return tx(['notes'], 'readonly', (s) => s.index('day').getAll(day))
      .then((rows) => {
        const out = {};
        for (const r of rows) if (r.category_id === categoryId) out[r.person_id] = r.body;
        return out;
      });
  },

  /** Every non-empty note for one chore in a date range, for the drill-down. */
  notesForCategory(categoryId, from, to) {
    return tx(['notes'], 'readonly', (s) => s.index('category_id').getAll(categoryId))
      .then((rows) => rows
        .filter((r) => r.day >= from && r.day <= to && (r.body || '').trim())
        .sort((a, b) => b.day.localeCompare(a.day)));
  },

  // --- local writes (always mark dirty; sync drains them later) ---

  setClaim(day, categoryId, personId, checked) {
    const rec = {
      key: claimKey(day, categoryId, personId),
      day,
      category_id: categoryId,
      person_id: personId,
      checked: checked ? 1 : 0,
      updated_at: Date.now(),
      dirty: DIRTY,
    };
    return tx(['claims'], 'readwrite', (s) => s.put(rec)).then(() => rec);
  },

  setNote(day, categoryId, personId, body) {
    const rec = {
      key: `${day}|${categoryId}|${personId}`,
      day,
      category_id: categoryId,
      person_id: personId,
      body,
      updated_at: Date.now(),
      dirty: DIRTY,
    };
    return tx(['notes'], 'readwrite', (s) => s.put(rec)).then(() => rec);
  },

  // --- sync support ---

  pending() {
    return Promise.all([
      tx(['claims'], 'readonly', (s) => s.index('dirty').getAll(DIRTY)),
      tx(['notes'], 'readonly', (s) => s.index('dirty').getAll(DIRTY)),
    ]).then(([claims, notes]) => ({ claims, notes }));
  },

  /** Clear the dirty flag, but only if the record hasn't been re-edited since
   *  we snapshotted it -- otherwise a toggle made mid-flight is lost. */
  markClean(claims, notes) {
    return tx(['claims', 'notes'], 'readwrite', (t) => {
      const cs = t.objectStore('claims');
      for (const c of claims) {
        const get = cs.get(c.key);
        get.onsuccess = () => {
          const cur = get.result;
          if (cur && cur.updated_at === c.updated_at) cs.put({ ...cur, dirty: CLEAN });
        };
      }
      const ns = t.objectStore('notes');
      for (const n of notes) {
        const get = ns.get(n.key);
        get.onsuccess = () => {
          const cur = get.result;
          if (cur && cur.updated_at === n.updated_at) ns.put({ ...cur, dirty: CLEAN });
        };
      }
      return null;
    });
  },

  /** Apply a server pull. Server rows only win where they're strictly newer,
   *  so a local edit racing a pull survives. */
  applyRemote(data) {
    return tx(['people', 'categories', 'claims', 'notes'], 'readwrite', (t) => {
      for (const p of data.people || []) t.objectStore('people').put(p);

      const cats = t.objectStore('categories');
      for (const c of data.categories || []) {
        const get = cats.get(c.id);
        get.onsuccess = () => {
          const cur = get.result;
          if (!cur || cur.updated_at < c.updated_at) cats.put({ ...c, dirty: CLEAN });
        };
      }

      const claims = t.objectStore('claims');
      for (const c of data.claims || []) {
        const key = claimKey(c.day, c.category_id, c.person_id);
        const get = claims.get(key);
        get.onsuccess = () => {
          const cur = get.result;
          if (!cur || cur.updated_at < c.updated_at) {
            claims.put({ ...c, key, checked: c.checked ? 1 : 0, dirty: CLEAN });
          }
        };
      }

      const notes = t.objectStore('notes');
      for (const n of data.notes || []) {
        const key = `${n.day}|${n.category_id}|${n.person_id}`;
        const get = notes.get(key);
        get.onsuccess = () => {
          const cur = get.result;
          if (!cur || cur.updated_at < n.updated_at) notes.put({ ...n, key, dirty: CLEAN });
        };
      }
      return null;
    });
  },

  meta(k, fallback = null) {
    return tx(['meta'], 'readonly', (s) => s.get(k))
      .then((r) => (r === undefined || r === null ? fallback : r.v));
  },

  setMeta(k, v) {
    return tx(['meta'], 'readwrite', (s) => s.put({ k, v }));
  },
};
