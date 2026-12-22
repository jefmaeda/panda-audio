// Guarda o "handle" da pasta escolhida (File System Access API) no IndexedDB.
// chrome.storage não aceita FileSystemDirectoryHandle, mas o IndexedDB aceita
// porque usa structured clone. O popup/opções gravam e o offscreen lê.

const DB_NAME = "panda-audio";
const DB_VERSION = 1;
const STORE = "handles";
const LOCAL_DIR_KEY = "localDir";

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Não consegui abrir o IndexedDB."));
    req.onblocked = () => reject(new Error("O IndexedDB está bloqueado por outra aba."));
  });
  return dbPromise;
}

async function run(mode, operation) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    let result;
    try {
      const req = operation(store);
      if (req) req.onsuccess = () => { result = req.result; };
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error("Falha no IndexedDB."));
    tx.onabort = () => reject(tx.error || new Error("Operação cancelada no IndexedDB."));
  });
}

export function idbGet(key) {
  return run("readonly", (store) => store.get(key));
}

export function idbSet(key, value) {
  return run("readwrite", (store) => store.put(value, key));
}

export function idbDelete(key) {
  return run("readwrite", (store) => store.delete(key));
}

export function saveLocalDir(handle) {
  return idbSet(LOCAL_DIR_KEY, handle);
}

export function loadLocalDir() {
  return idbGet(LOCAL_DIR_KEY);
}

export function clearLocalDir() {
  return idbDelete(LOCAL_DIR_KEY);
}

export async function queryLocalDirPermission() {
  const handle = await loadLocalDir();
  if (!handle) return { handle: null, state: "missing" };
  try {
    const state = await handle.queryPermission({ mode: "readwrite" });
    return { handle, state };
  } catch (e) {
    return { handle, state: "unknown" };
  }
}
