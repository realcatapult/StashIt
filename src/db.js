// Tiny IndexedDB wrapper. Everything (files included) stays in this browser.
const DB_NAME = 'stashit';
const DB_VERSION = 2;
const STORES = ['classes', 'docs', 'tests', 'onepagers', 'settings'];

let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of STORES) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: name === 'settings' ? 'key' : 'id' });
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    const r = fn(s);
    if (r && 'onsuccess' in r) r.onsuccess = () => (result = r.result);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const db = {
  all: (store) => tx(store, 'readonly', (s) => s.getAll()),
  get: (store, id) => tx(store, 'readonly', (s) => s.get(id)),
  put: (store, value) => tx(store, 'readwrite', (s) => s.put(value)),
  del: (store, id) => tx(store, 'readwrite', (s) => s.delete(id)),
  clear: (store) => tx(store, 'readwrite', (s) => s.clear()),
};

export async function getSetting(key, fallback = null) {
  const row = await db.get('settings', key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  return db.put('settings', { key, value });
}

export const uid = () =>
  (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

// ---- Backup: export / import everything as one JSON file ----
function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export async function exportAll() {
  const [classes, docs, tests, onepagers] = await Promise.all(
    ['classes', 'docs', 'tests', 'onepagers'].map((s) => db.all(s)),
  );
  const docsOut = [];
  for (const d of docs) {
    docsOut.push({ ...d, blob: d.blob ? await blobToDataURL(d.blob) : null });
  }
  return new Blob([JSON.stringify({ app: 'stashit', version: 1, classes, docs: docsOut, tests, onepagers })], {
    type: 'application/json',
  });
}

export async function importAll(file) {
  const data = JSON.parse(await file.text());
  if (data.app !== 'stashit') throw new Error('That file is not a StashIt backup.');
  for (const c of data.classes || []) await db.put('classes', c);
  for (const d of data.docs || []) {
    const blob = d.blob ? await (await fetch(d.blob)).blob() : null;
    await db.put('docs', { ...d, blob });
  }
  for (const t of data.tests || []) await db.put('tests', t);
  for (const o of data.onepagers || []) await db.put('onepagers', o);
}
