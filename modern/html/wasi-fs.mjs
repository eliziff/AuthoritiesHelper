// Minimal in-memory virtual filesystem for WASI preview1: holds static assets (/doc/doc.safetensors)
// and empty placeholder entries / stat overrides for files served or written via mounted-files.mjs.
const dirs = new Set(["/"]);
const files = new Map();
const statOverrides = new Map();
const handles = new Map();
let nextFd = 10;

const norm = (input) => {
  const parts = [];
  for (const part of String(input).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop(); else parts.push(part);
  }
  return `/${parts.join("/")}`;
};
const parentOf = (p) => { const idx = p.lastIndexOf("/"); return idx <= 0 ? "/" : p.slice(0, idx); };
const err = (code, p) => Object.assign(new Error(`${code}: ${p}`), { code });
const makeStat = (isDir, size, mtimeMs = 0) => ({
  size, atimeMs: mtimeMs, mtimeMs, ctimeMs: mtimeMs,
  isDirectory: () => isDir, isFile: () => !isDir,
});

/** Overrides reported size/mtime for a mounted placeholder file without backing bytes. */
export function mountStat(path, size, mtimeMs) {
  statOverrides.set(norm(path), { size, mtimeMs });
}

export function existsSync(path) {
  const p = norm(path);
  return dirs.has(p) || files.has(p);
}

export function statSync(path) {
  const p = norm(path);
  if (dirs.has(p)) return makeStat(true, 0);
  const file = files.get(p);
  if (!file) throw err("ENOENT", p);
  const ov = statOverrides.get(p);
  return makeStat(false, ov ? ov.size : file.bytes.byteLength, ov ? ov.mtimeMs : file.mtimeMs);
}

export function mkdirSync(path, options) {
  const p = norm(path);
  if (dirs.has(p)) { if (!options?.recursive) throw err("EEXIST", p); return; }
  if (files.has(p)) throw err("EEXIST", p);
  if (options?.recursive) {
    let cur = "";
    for (const seg of p.slice(1).split("/")) {
      if (!seg) continue;
      cur += `/${seg}`;
      if (files.has(cur)) throw err("EEXIST", cur);
      dirs.add(cur);
    }
    return;
  }
  if (!dirs.has(parentOf(p))) throw err("ENOENT", p);
  dirs.add(p);
}

export function readdirSync(path, options) {
  const p = norm(path);
  if (!dirs.has(p)) throw err(files.has(p) ? "ENOTDIR" : "ENOENT", p);
  const prefix = p === "/" ? "/" : `${p}/`, seen = new Map();
  const collect = (key, isDir) => {
    if (!key.startsWith(prefix)) return;
    const rest = key.slice(prefix.length);
    if (!rest) return;
    const slash = rest.indexOf("/");
    const name = slash === -1 ? rest : rest.slice(0, slash);
    seen.set(name, slash !== -1 || isDir);
  };
  for (const d of dirs) if (d !== p) collect(d, true);
  for (const f of files.keys()) collect(f, false);
  const names = [...seen.keys()];
  if (!options?.withFileTypes) return names;
  return names.map((name) => {
    const isDir = seen.get(name);
    return { name, isDirectory: () => isDir, isFile: () => !isDir };
  });
}

export function rmSync(path, options) {
  const p = norm(path);
  if (!existsSync(p)) { if (!options?.force) throw err("ENOENT", p); return; }
  if (files.delete(p)) { statOverrides.delete(p); return; }
  if (!options?.recursive) throw err("EISDIR", p);
  const prefix = p === "/" ? "/" : `${p}/`;
  for (const f of [...files.keys()]) if (f.startsWith(prefix)) { files.delete(f); statOverrides.delete(f); }
  for (const d of [...dirs]) if (d === p || d.startsWith(prefix)) dirs.delete(d);
}

export function openSync(path) {
  const p = norm(path);
  if (dirs.has(p)) throw err("EISDIR", p);
  if (!files.has(p)) throw err("ENOENT", p);
  const fd = nextFd++;
  handles.set(fd, { path: p });
  return fd;
}

export function closeSync(fd) {
  if (!handles.delete(fd)) throw err("EBADF", fd);
}

export function fstatSync(fd) {
  const h = handles.get(fd), f = h && files.get(h.path);
  if (!f) throw err("EBADF", fd);
  const ov = statOverrides.get(h.path);
  return makeStat(false, ov ? ov.size : f.bytes.byteLength, ov ? ov.mtimeMs : f.mtimeMs);
}

export function readSync(fd, buffer, offset = 0, length = buffer.byteLength - offset, position = 0) {
  const h = handles.get(fd), f = h && files.get(h.path);
  if (!f) throw err("EBADF", fd);
  const pos = position ?? 0, count = Math.min(length, Math.max(0, f.bytes.byteLength - pos));
  buffer.set(f.bytes.subarray(pos, pos + count), offset);
  return count;
}

export function writeFileSync(path, data) {
  const p = norm(path);
  if (dirs.has(p)) throw err("EISDIR", p);
  if (!dirs.has(parentOf(p))) throw err("ENOENT", p);
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  files.set(p, { bytes, mtimeMs: Date.now() });
  statOverrides.delete(p);
}

export function rmdirSync(path) {
  const p = norm(path);
  if (files.has(p)) throw err("ENOTDIR", p);
  if (!dirs.has(p)) throw err("ENOENT", p);
  const prefix = p === "/" ? "/" : `${p}/`;
  for (const d of dirs) if (d.startsWith(prefix)) throw err("ENOTEMPTY", p);
  for (const f of files.keys()) if (f.startsWith(prefix)) throw err("ENOTEMPTY", p);
  dirs.delete(p);
}

export default {
  mountStat, existsSync, statSync, mkdirSync, rmdirSync, readdirSync, rmSync,
  openSync, closeSync, fstatSync, readSync, writeFileSync,
};
