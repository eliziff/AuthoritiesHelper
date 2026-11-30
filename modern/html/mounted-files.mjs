// Block-cached in-place reader for user-picked Files/Blobs or ranged HTTP files served to the WASI engine.
// Reads go in 64 KB blocks with read-ahead so engine.wasm's own C SQLite reads local databases directly via WASI.
import fs, { mountStat } from "./wasi-fs.mjs";

const BLOCK = 64 * 1024, BLOCKS = 512, AHEAD = 16;
const files = new Map(); // path -> Blob or { url, size, lastModified }
const writable = new Map(); // path -> FileSystemSyncAccessHandle (OPFS in Worker)
const read = new WeakMap(); // file -> { blob, blocks, run, last }

function asRollbackJournal(target, start, done) {
  if (start <= 18 && start + done > 19 && target[18 - start] === 2) target[18 - start] = target[19 - start] = 1;
  return done;
}

function readServed({ url }, start, end) {
  if (start >= end) return new Uint8Array(0);
  const request = new XMLHttpRequest();
  request.open("GET", url, false);
  request.responseType = "arraybuffer";
  request.setRequestHeader("Range", `bytes=${start}-${end - 1}`);
  request.send();
  if (request.status !== 206) throw new Error(`${url} answered ${request.status} to a ranged read`);
  return new Uint8Array(request.response);
}

function readBlock(entry, index) {
  let block = entry.blocks.get(index);
  if (block) { entry.blocks.delete(index); entry.blocks.set(index, block); return block; }
  entry.run = entry.last === index - 1 ? Math.min((entry.run ?? 1) * 2, AHEAD) : 1;
  const start = index * BLOCK, end = Math.min((index + entry.run) * BLOCK, entry.blob.size);
  const bytes = entry.blob.url ? readServed(entry.blob, start, end)
    : new Uint8Array(new FileReaderSync().readAsArrayBuffer(entry.blob.slice(start, end)));
  const count = Math.max(1, Math.ceil(bytes.length / BLOCK));
  for (let k = 0; k < count; k++) {
    entry.blocks.set(index + k, bytes.subarray(k * BLOCK, (k + 1) * BLOCK));
    if (entry.blocks.size > BLOCKS) entry.blocks.delete(entry.blocks.keys().next().value);
  }
  entry.last = index + count - 1;
  return entry.blocks.get(index);
}

function readInto(file, target, start) {
  if (!read.has(file)) read.set(file, { blob: file, blocks: new Map() });
  const entry = read.get(file);
  let done = 0;
  while (done < target.length && start + done < file.size) {
    const at = start + done, block = readBlock(entry, Math.floor(at / BLOCK));
    const from = at % BLOCK, count = Math.min(target.length - done, block.length - from);
    if (count <= 0) break;
    target.set(block.subarray(from, from + count), done);
    done += count;
  }
  return asRollbackJournal(target, start, done);
}

function placePlaceholder(filename, file) {
  if (!file) { files.delete(filename); fs.rmSync(filename, { force: true }); return; }
  files.set(filename, file);
  const parent = filename.slice(0, filename.lastIndexOf("/"));
  if (parent) fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(filename, "");
  mountStat(filename, file.size, file.lastModified ?? 0);
}

/** Mounts `file` at `filename` and validates it with `validate(filename)` (returning refusal suffix or null/""). */
export function mountFile(filename, file, validate) {
  writable.delete(filename);
  if (!file) { placePlaceholder(filename, null); return; }
  const previous = files.get(filename) ?? null;
  placePlaceholder(filename, file);
  const reason = validate ? validate(filename) : "";
  if (reason) {
    placePlaceholder(filename, previous);
    throw new Error(`${file.name || filename.slice(filename.lastIndexOf("/") + 1)} cannot be used${reason}.`);
  }
}

/** Mounts an OPFS FileSystemSyncAccessHandle read-write at `filename` while the installer writes to it. */
export function mountWritable(filename, accessHandle) {
  files.delete(filename);
  if (!accessHandle) { writable.delete(filename); fs.rmSync(filename, { force: true }); return; }
  writable.set(filename, accessHandle);
  const parent = filename.slice(0, filename.lastIndexOf("/"));
  if (parent) fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(filename, "");
  mountStat(filename, accessHandle.getSize(), Date.now());
}

const WRITE_CHUNK = 1024 * 1024;
/** Writable SyncAccessHandle-compatible buffer over an optional initial Blob (used on file:// via IndexedDB). */
export function createChunkedWritable(initialBlob = null) {
  let size = initialBlob?.size ?? 0;
  const dirty = new Map();
  const reader = typeof FileReaderSync === "function" ? new FileReaderSync() : null;

  const loadChunk = (index) => {
    let chunk = dirty.get(index);
    if (chunk) return chunk;
    chunk = new Uint8Array(WRITE_CHUNK);
    const start = index * WRITE_CHUNK;
    if (initialBlob && start < initialBlob.size && reader) {
      const slice = initialBlob.slice(start, Math.min(start + WRITE_CHUNK, initialBlob.size));
      chunk.set(new Uint8Array(reader.readAsArrayBuffer(slice)));
    }
    dirty.set(index, chunk);
    return chunk;
  };

  const readSlice = (index, from, take, target, outOffset) => {
    const cached = dirty.get(index);
    if (cached) { target.set(cached.subarray(from, from + take), outOffset); return; }
    const start = index * WRITE_CHUNK + from;
    if (initialBlob && start < initialBlob.size && reader) {
      const avail = Math.min(take, initialBlob.size - start);
      target.set(new Uint8Array(reader.readAsArrayBuffer(initialBlob.slice(start, start + avail))), outOffset);
      if (avail < take) target.fill(0, outOffset + avail, outOffset + take);
    } else {
      target.fill(0, outOffset, outOffset + take);
    }
  };

  return {
    getSize: () => size,
    read(target, { at = 0 } = {}) {
      const avail = Math.max(0, Math.min(target.byteLength, size - at));
      let done = 0;
      while (done < avail) {
        const pos = at + done, index = Math.floor(pos / WRITE_CHUNK), inside = pos % WRITE_CHUNK;
        const take = Math.min(avail - done, WRITE_CHUNK - inside);
        readSlice(index, inside, take, target, done);
        done += take;
      }
      return done;
    },
    write(chunk, { at = 0 } = {}) {
      let done = 0;
      while (done < chunk.byteLength) {
        const pos = at + done, index = Math.floor(pos / WRITE_CHUNK), inside = pos % WRITE_CHUNK;
        const take = Math.min(chunk.byteLength - done, WRITE_CHUNK - inside);
        loadChunk(index).set(chunk.subarray(done, done + take), inside);
        done += take;
      }
      if (at + done > size) size = at + done;
      return done;
    },
    truncate(newSize) {
      const next = Math.max(0, Number(newSize));
      if (next < size) {
        const keep = Math.ceil(next / WRITE_CHUNK);
        for (const key of dirty.keys()) if (key >= keep) dirty.delete(key);
        const tail = next % WRITE_CHUNK;
        if (tail > 0) { const last = dirty.get(keep - 1); if (last) last.fill(0, tail); }
      }
      size = next;
    },
    flush() {},
    close() {},
    toBlob() {
      if (size === 0) return null;
      const parts = [], count = Math.ceil(size / WRITE_CHUNK);
      for (let i = 0; i < count; i += 1) {
        const start = i * WRITE_CHUNK, end = Math.min(start + WRITE_CHUNK, size), len = end - start;
        const cached = dirty.get(i);
        if (cached) parts.push(cached.subarray(0, len));
        else if (initialBlob && start < initialBlob.size) {
          parts.push(initialBlob.slice(start, Math.min(end, initialBlob.size)));
          if (end > initialBlob.size) parts.push(new Uint8Array(end - initialBlob.size));
        } else parts.push(new Uint8Array(len));
      }
      return new Blob(parts, { type: "application/vnd.sqlite3" });
    },
  };
}

export const mounted = {
  writable: (filename) => writable.has(filename),
  size: (filename) => writable.get(filename)?.getSize() ?? files.get(filename)?.size,
  read: (filename, target, position) => {
    const handle = writable.get(filename);
    return handle ? handle.read(target, { at: position }) : readInto(files.get(filename), target, position);
  },
  write: (filename, chunk, position) => writable.get(filename).write(chunk, { at: position }),
  truncate: (filename, size) => writable.get(filename).truncate(size),
  flush: (filename) => writable.get(filename)?.flush(),
};
