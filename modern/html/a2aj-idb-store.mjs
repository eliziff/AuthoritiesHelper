// IndexedDB storage for the local A2AJ SQLite database (a Blob) and offline preference when opened as a
// single HTML file (file://), where OPFS is unavailable and Workers on blob:null cannot open IndexedDB directly.
let database;
const open = () => database ??= new Promise((resolve) => {
  try {
    const request = indexedDB.open("authorities-a2aj-store", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("store");
    request.onsuccess = () => {
      request.result.onversionchange = () => { request.result.close(); database = undefined; };
      resolve(request.result);
    };
    request.onerror = request.onblocked = () => resolve(null);
  } catch { resolve(null); }
});

/** Reads the kept A2AJ database Blob and offline preference. */
export const readA2AJStore = () => open().then((db) => !db ? { blob: null, localOnly: false } : new Promise((resolve) => {
  const tx = db.transaction("store");
  const blobReq = tx.objectStore("store").get("db");
  const prefsReq = tx.objectStore("store").get("prefs");
  tx.oncomplete = () => resolve({
    blob: blobReq.result instanceof Blob && blobReq.result.size > 0 ? blobReq.result : null,
    localOnly: Boolean(prefsReq.result?.localOnly),
  });
  tx.onerror = tx.onabort = () => resolve({ blob: null, localOnly: false });
})).catch(() => ({ blob: null, localOnly: false }));

/** Stores or removes the A2AJ database Blob alongside its offline preference. */
export const writeA2AJStore = (blob, localOnly) => open().then((db) => !db ? undefined : new Promise((resolve, reject) => {
  const tx = db.transaction("store", "readwrite"), store = tx.objectStore("store");
  if (blob instanceof Blob && blob.size > 0) store.put(blob, "db"); else store.delete("db");
  store.put({ localOnly: Boolean(localOnly && blob) }, "prefs");
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Could not save offline database to browser storage."));
}));

/** Updates only the offline preference without rewriting the database Blob. */
export const writeA2AJLocalOnly = (localOnly) => open().then((db) => !db ? undefined : new Promise((resolve, reject) => {
  const tx = db.transaction("store", "readwrite");
  tx.objectStore("store").put({ localOnly: Boolean(localOnly) }, "prefs");
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Could not update offline preference."));
}));
