// One-click browser installer and manager for the local A2AJ SQLite store (a2aj.sqlite).
// Keeps the database as an IndexedDB Blob (authorities-a2aj-store) via page-bridge.mjs so a
// standalone single-file HTML opened directly from disk (file://) installs, updates, and queries offline.
import { structureNative } from "../../../backend/src/lib/structureNative";
import {
  a2ajStoreStatus,
  fetchAllA2AJSnapshots,
  resolveParquetUrl,
  runA2AJInstall,
} from "../../../backend/src/lib/a2ajParquet";
import { mountStore } from "./local-stores.mjs";
import { createChunkedWritable, mountWritable } from "./mounted-files.mjs";
import { createSha256 } from "./sha256.mjs";

const A2AJ = "/stores/a2aj/a2aj.sqlite";

// IndexedDB bridge with page-bridge.mjs (Workers spawned from a blob:null URL on file:// cannot open IndexedDB directly).
let nextIdbId = 0;
const idbPending = new Map();
export function a2ajIdbAnswered({ id, result, error }) {
  const slot = idbPending.get(id);
  if (!slot) return;
  idbPending.delete(id);
  if (error) slot.reject(new Error(error)); else slot.resolve(result);
}
function idbRequest(op, payload = {}) {
  const id = `a2aj-idb-${++nextIdbId}`;
  return new Promise((resolve, reject) => {
    idbPending.set(id, { resolve, reject });
    self.postMessage({ type: "a2aj-idb", id, op, ...payload });
  });
}

async function readStored() {
  const { blob, localOnly } = await idbRequest("read");
  return { file: blob ?? null, localOnly: Boolean(localOnly) };
}

/** Auto-mounts an existing local A2AJ store at worker startup. */
export async function autoMountA2AJ() {
  try {
    const { file, localOnly } = await readStored();
    if (!file) return null;
    await mountStore({ store: "a2aj", file, localOnly });
    return { store: "a2aj", file, localOnly };
  } catch (error) {
    console.warn("Could not auto-mount local A2AJ store", error);
    return null;
  }
}

async function buildStatus({ fetchRemote = true, signal } = {}) {
  const { file, localOnly } = await readStored();
  if (file) await mountStore({ store: "a2aj", file, localOnly });
  let snapshots = {};
  let remoteError = null;
  if (fetchRemote) {
    try {
      snapshots = await fetchAllA2AJSnapshots(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      remoteError = error instanceof Error ? error.message : "Could not check Hugging Face for updates.";
    }
  }
  const rows = file || Object.keys(snapshots).length ? await a2ajStoreStatus(snapshots, file ? A2AJ : "/missing/a2aj.sqlite") : [];
  const courts = rows.map((row) => ({
    kind: row.kind,
    court: row.court,
    documents: row.installed?.documents ?? 0,
    installedSha256: row.installed?.sha256 ?? null,
    installedSize: row.installed?.size ?? null,
    remoteSha256: row.remote?.sha256 ?? null,
    remoteSize: row.remote?.size ?? null,
    updateAvailable: !!row.installed && !!row.remote && row.installed.sha256 !== row.remote.sha256,
  }));
  const installed = courts.some((court) => court.installedSha256 !== null || court.documents > 0);
  return { installed, localOnly, remoteError, courts };
}

export async function a2ajStatus(input, { signal } = {}) {
  const data = await buildStatus({ fetchRemote: input?.fetchRemote !== false, signal });
  return { data };
}

async function obtainParquetBlob(snapshot, file, signal, fetched) {
  const url = resolveParquetUrl(snapshot.repository, snapshot.revision, file.path);
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) {
    throw new Error(`Hugging Face did not send ${snapshot.repository}/${file.path} (${response.status}).`);
  }
  const hasher = createSha256();
  const chunks = [];
  let total = 0;
  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      hasher.update(value);
      chunks.push(value);
      total += value.byteLength;
      fetched(value.byteLength);
    }
  }
  if (total !== file.size || hasher.digest() !== file.sha256) {
    throw new Error(`The downloaded ${snapshot.repository}/${file.path} did not match its published SHA-256. Try again.`);
  }
  const blob = new Blob(chunks);
  return {
    buffer: { byteLength: blob.size, slice: (start, end = blob.size) => blob.slice(start, end).arrayBuffer() },
    cleanup: async () => { chunks.length = 0; },
  };
}

export async function a2ajInstall(input, { signal, progress } = {}) {
  const wanted = new Set(input?.courts ?? []);
  const remove = new Set(input?.remove ?? []);
  const initial = await readStored();
  const localOnly = input?.localOnly !== undefined ? Boolean(input.localOnly) : initial.localOnly;
  if (input?.localOnly !== undefined) await idbRequest("local-only", { localOnly });

  progress?.({ kind: "cases", court: "", phase: "download", downloaded: 0, toDownload: 0, documents: 0 });
  const snapshots = await fetchAllA2AJSnapshots(signal);

  if (initial.file) await mountStore({ store: "a2aj", file: initial.file, localOnly: false });
  const status = await a2ajStoreStatus(snapshots, initial.file ? A2AJ : "/missing/a2aj.sqlite");

  await mountStore({ store: "a2aj", file: null, localOnly });
  structureNative().sqliteForget?.();

  let remainingCourts = 0;
  let mountedFile = null;
  let writer = createChunkedWritable(initial.file);
  mountWritable(A2AJ, writer);
  const flushToIdb = async () => {
    structureNative().a2ajInstallClose(A2AJ, new Date().toISOString(), false);
    mountWritable(A2AJ, null);
    const nextBlob = writer.toBlob();
    await idbRequest("write", { blob: nextBlob, localOnly });
    const { blob: savedBlob } = await idbRequest("read");
    return savedBlob;
  };
  try {
    await runA2AJInstall({
      store: A2AJ,
      wal: false,
      snapshots,
      status,
      wanted,
      remove,
      signal,
      progress: (p) => progress?.(p),
      obtainParquet: (snapshot, file, fetched) => obtainParquetBlob(snapshot, file, signal, fetched),
      onCourtCommitted: async () => {
        // Persist each finished court to IndexedDB and swap back to a clean chunked writer over the saved Blob
        // so installing all courts keeps RAM bounded to one court at a time.
        const savedBlob = await flushToIdb();
        writer = createChunkedWritable(savedBlob);
        mountWritable(A2AJ, writer);
        structureNative().a2ajInstallOpen(A2AJ, false);
      },
    });
  } finally {
    const savedBlob = await flushToIdb();
    if (savedBlob) {
      await mountStore({ store: "a2aj", file: savedBlob, localOnly });
      remainingCourts = (structureNative().a2ajCourts(A2AJ) ?? []).length;
    }
    if (remainingCourts === 0) {
      await mountStore({ store: "a2aj", file: null, localOnly: false });
      await idbRequest("write", { blob: null, localOnly: false });
    } else {
      mountedFile = savedBlob;
    }
  }

  const data = await buildStatus({ fetchRemote: true, signal });
  return {
    data,
    mount: { store: "a2aj", file: mountedFile, localOnly: remainingCourts > 0 ? localOnly : false },
  };
}

export async function a2ajRemove(_input, { signal } = {}) {
  await mountStore({ store: "a2aj", file: null, localOnly: false });
  structureNative().sqliteForget?.();
  await idbRequest("write", { blob: null, localOnly: false });
  const data = await buildStatus({ fetchRemote: true, signal });
  return {
    data,
    mount: { store: "a2aj", file: null, localOnly: false },
  };
}

export async function a2ajSetLocalOnly(input) {
  const localOnly = Boolean(input?.localOnly);
  await idbRequest("local-only", { localOnly });
  const { file } = await readStored();
  await mountStore({ store: "a2aj", file, localOnly: file ? localOnly : false });
  return {
    data: { localOnly: file ? localOnly : false },
    mount: { store: "a2aj", file, localOnly: file ? localOnly : false },
  };
}
