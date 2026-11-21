// A warmed engine's memory, kept in this browser (IndexedDB) under the engine's id: a runtime started later is given it
// and its engine is warm in a fifth of a second, where building every grammar takes two or three (runtime-worker.mjs,
// wasi.mjs `initialize`). One is kept, the engine's that the page carries. Losing it only costs a warm-up.
let database;
const open = () => database ??= new Promise((resolve) => {
  try {
    const request = indexedDB.open("authorities-engine-image", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("image");
    request.onsuccess = () => {
      // Let go when the page's data is cleared, so it can be deleted.
      request.result.onversionchange = () => { request.result.close(); database = undefined; };
      resolve(request.result);
    };
    request.onerror = request.onblocked = () => resolve(null);
  } catch { resolve(null); }
});

/** The memory kept for the engine `id` (a Blob), or null. */
export const readEngineImage = (id) => !id ? Promise.resolve(null) : open().then((db) => db && new Promise((resolve) => {
  const request = db.transaction("image").objectStore("image").get("engine");
  request.onsuccess = () => resolve(request.result?.id === id ? request.result.memory : null);
  request.onerror = () => resolve(null);
})).catch(() => null);

/** Keeps `memory` (a Blob) as the engine `id`'s in place of what was kept; with none, keeps nothing. */
export const writeEngineImage = (id, memory) => open().then((db) => db && new Promise((resolve) => {
  const transaction = db.transaction("image", "readwrite"), store = transaction.objectStore("image");
  if (id && memory) store.put({ id, memory }, "engine"); else store.delete("engine");
  transaction.oncomplete = transaction.onerror = transaction.onabort = () => resolve();
})).catch(() => {});
