// Scores are stored in the browser (IndexedDB) on this Mac.
const DB = 'trumpet-trainer', STORE = 'scores';

let dbPromise = null;
function open() {
  // one shared connection, so saves happen in the order they were made
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbPromise = null; rej(r.error); };
  });
  return dbPromise;
}
async function tx(mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => res(out instanceof IDBRequest ? out.result : out);
    t.onerror = () => rej(t.error);
  });
}

export const allScores = async () => (await tx('readonly', (s) => s.getAll())).sort((a, b) => (b.lastPlayed || b.created) - (a.lastPlayed || a.created));
export const getScore = (id) => tx('readonly', (s) => s.get(id));
export const putScore = (score) => tx('readwrite', (s) => s.put(score));
export const deleteScore = (id) => tx('readwrite', (s) => s.delete(id));
