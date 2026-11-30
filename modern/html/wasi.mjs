// WASI preview1 for the legal-structure engine, over the runtime's shared
// in-memory filesystem. The engine and the TypeScript runtime therefore read
// and write the same files (PDF projection caches, journal inputs).
// Only the calls the engine imports are implemented.

const ERRNO = { SUCCESS: 0, ACCES: 2, BADF: 8, EXIST: 20, INVAL: 28, IO: 29, ISDIR: 31,
  NOENT: 44, NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55 };
const CODES = { ENOENT: ERRNO.NOENT, EEXIST: ERRNO.EXIST, EISDIR: ERRNO.ISDIR, ENOTDIR: ERRNO.NOTDIR,
  ENOTEMPTY: ERRNO.NOTEMPTY, EACCES: ERRNO.ACCES, EPERM: ERRNO.ACCES, EBADF: ERRNO.BADF, EINVAL: ERRNO.INVAL };
const FILETYPE = { CHARACTER_DEVICE: 2, DIRECTORY: 3, REGULAR_FILE: 4 };
const OFLAGS = { CREAT: 1, DIRECTORY: 2, EXCL: 4, TRUNC: 8 };
const FDFLAGS_APPEND = 1;
const RIGHT_FD_WRITE = 1n << 6n;

class WasiExit extends Error {
  constructor(code) { super(`WASI exit ${code}`); this.code = code; }
}

/** @param {import("node:fs")} fs a synchronous Node-style filesystem (memfs)
 *  @param {{ size(path: string): number | undefined, read(path: string, target: Uint8Array, position: number): number }}
 *    [options.mounted] files read in place from elsewhere (the stores the user picked), whose paths in `fs` stand in
 *    for them */
export function createWasi(fs, { stdout = console.log, stderr = console.error, env = {}, mounted, fetch: fetchImpl = globalThis.fetch } = {}) {
  let memory, exports;
  const view = () => new DataView(memory.buffer);
  const bytes = () => new Uint8Array(memory.buffer);
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  const text = (pointer, length) => decoder.decode(bytes().subarray(pointer, pointer + length));
  const fds = new Map([
    [0, { kind: "stdio" }], [1, { kind: "stdio", write: stdout }], [2, { kind: "stdio", write: stderr }],
    [3, { kind: "dir", path: "/", preopen: "/" }],
  ]);
  let nextFd = 4;
  const environ = Object.entries(env).map(([name, value]) => encoder.encode(`${name}=${value}\0`));
  const resolve = (fd, pointer, length) => {
    const base = fds.get(fd);
    if (base?.kind !== "dir") return null;
    const relative = text(pointer, length);
    const joined = relative.startsWith("/") ? relative : `${base.path.replace(/\/$/, "")}/${relative}`;
    const parts = [];
    for (const part of joined.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") parts.pop(); else parts.push(part);
    }
    return `/${parts.join("/")}`;
  };
  const errno = (error) => CODES[error?.code] ?? ERRNO.IO;
  const guard = (operation) => {
    try { return operation() ?? ERRNO.SUCCESS; }
    catch (error) { if (error instanceof WasiExit) throw error; return errno(error); }
  };
  const iovecs = (pointer, count) => Array.from({ length: count }, (_, index) => ({
    buffer: view().getUint32(pointer + index * 8, true), length: view().getUint32(pointer + index * 8 + 4, true),
  }));
  // A mounted file's path in `fs` stats as the file (live size for writable OPFS handles).
  const mountedStat = (target) => {
    const stat = fs.statSync(target), size = mounted?.size(target);
    if (size === undefined) return stat;
    const wrapped = Object.create(stat);
    wrapped.size = size;
    return wrapped;
  };
  const fileStat = (entry) => entry.mounted ? mountedStat(entry.mounted) : fs.fstatSync(entry.handle);
  /** Reads a file's bytes at `position` into the iovecs; the number read. */
  const readAt = (entry, pointer, count, position) => {
    let total = 0;
    for (const { buffer, length } of iovecs(pointer, count)) {
      const read = entry.mounted ? mounted.read(entry.mounted, bytes().subarray(buffer, buffer + length), position + total)
        : fs.readSync(entry.handle, bytes(), buffer, length, position + total);
      total += read;
      if (read < length) break;
    }
    return total;
  };
  const writeFilestat = (pointer, stat) => {
    const out = view();
    out.setBigUint64(pointer, 0n, true);
    out.setBigUint64(pointer + 8, BigInt(stat.ino ?? 0), true);
    out.setUint8(pointer + 16, stat.isDirectory() ? FILETYPE.DIRECTORY : FILETYPE.REGULAR_FILE);
    out.setBigUint64(pointer + 24, BigInt(stat.nlink ?? 1), true);
    out.setBigUint64(pointer + 32, BigInt(stat.size), true);
    for (const [offset, time] of [[40, stat.atimeMs], [48, stat.mtimeMs], [56, stat.ctimeMs]])
      out.setBigUint64(pointer + offset, BigInt(Math.round((time ?? 0) * 1e6)), true);
  };

  // One of the engine's requests (legal-structure-features http.rs) carried by an XHR: waited on here, or, given
  // `answered`, begun and its reply handed to that.
  const carry = ({ url, accept, body, contentType, authorization }, answered) => {
    const request = new XMLHttpRequest();
    const reply = () => request.status ? { status: request.status, body: request.responseText,
      retryAfter: request.getResponseHeader("retry-after") } : { failure: "unreachable" };
    try {
      request.open(body == null ? "GET" : "POST", url, !!answered);
      request.timeout = 15_000;
      request.setRequestHeader("Accept", accept);
      if (body != null) request.setRequestHeader("Content-Type", contentType);
      if (authorization != null) request.setRequestHeader("Authorization", authorization);
      if (answered) {
        request.onload = () => answered(reply());
        request.onerror = request.onabort = () => answered({ failure: "unreachable" });
        request.ontimeout = () => answered({ failure: "timeout" });
      }
      request.send(body);
      return answered ? undefined : reply();
    } catch (error) {
      const failed = { failure: error?.name === "TimeoutError" ? "timeout" : "unreachable" };
      return answered ? answered(failed) : failed;
    }
  };
  const carryAsync = async ({ url, accept, body, contentType, authorization }) => {
    const headers = { Accept: accept };
    if (body != null) headers["Content-Type"] = contentType;
    if (authorization != null) headers.Authorization = authorization;
    try {
      const response = await fetchImpl(url, {
        method: body == null ? "GET" : "POST",
        headers,
        ...(body != null ? { body } : {}),
        ...(typeof AbortSignal?.timeout === "function" ? { signal: AbortSignal.timeout(15_000) } : {}),
      });
      return {
        status: response.status,
        body: await response.text(),
        retryAfter: response.headers.get("retry-after"),
      };
    } catch (error) {
      return { failure: error?.name === "TimeoutError" ? "timeout" : "unreachable" };
    }
  };
  // Requests begun are out four at a time, as the lookups of a runtime with threads are (mapBounded), however many
  // calls ask at once: the sources answering them count and limit requests. One asked while it is already out for
  // another call is that same request (several lookups begin by asking what their source covers).
  const queued = [], flying = new Map();
  let flights = 0;
  const begun = (asked) => {
    const go = (answered) => {
      flights += 1;
      void carryAsync(JSON.parse(asked)).then((answer) => {
        flights -= 1;
        queued.shift()?.();
        answered(answer);
      });
    };
    const reply = new Promise((answered) => { if (flights < 4) go(answered); else queued.push(() => go(answered)); })
      .finally(() => flying.delete(asked));
    flying.set(asked, reply);
    return reply;
  };
  // The engine call being made by `pass`: the replies its requests have had, and how many of each it has taken.
  let passing = null;
  // The reply goes back in a frame the engine allocated, its length first. A call made by `pass` is not held up by a
  // request: it takes the replies earlier calls waited for, in the order it asked, and the first request it has no
  // reply to is begun and the engine told so (`pending`), as it is of each after it, which may hang on that reply.
  const send = (pointer, length) => {
    const asked = text(pointer, length);
    let reply;
    if (!passing) reply = carry(JSON.parse(asked));
    else {
      const { replies, taken } = passing, had = replies.get(asked) ?? [], turn = taken.get(asked) ?? 0;
      taken.set(asked, turn + 1);
      if (turn < had.length) reply = had[turn];
      else {
        passing.waiting ??= (flying.get(asked) ?? begun(asked)).then((answer) => { replies.set(asked, [...had, answer]); });
        reply = { pending: true };
      }
    }
    const out = encoder.encode(JSON.stringify(reply)), frame = exports.authorities_alloc(out.length + 4);
    view().setUint32(frame, out.length, true);
    bytes().set(out, frame + 4);
    return frame;
  };
  const imports = {
    args_get: () => ERRNO.SUCCESS,
    args_sizes_get: (count, size) => { view().setUint32(count, 0, true); view().setUint32(size, 0, true); return 0; },
    environ_get: (pointers, buffer) => {
      for (const [index, entry] of environ.entries()) {
        view().setUint32(pointers + index * 4, buffer, true);
        bytes().set(entry, buffer); buffer += entry.length;
      }
      return ERRNO.SUCCESS;
    },
    environ_sizes_get: (count, size) => {
      view().setUint32(count, environ.length, true);
      view().setUint32(size, environ.reduce((total, entry) => total + entry.length, 0), true);
      return ERRNO.SUCCESS;
    },
    clock_time_get: (_id, _precision, pointer) => {
      view().setBigUint64(pointer, BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6)), true);
      return ERRNO.SUCCESS;
    },
    random_get: (pointer, length) => {
      for (let offset = 0; offset < length; offset += 65_536)
        crypto.getRandomValues(bytes().subarray(pointer + offset, pointer + Math.min(length, offset + 65_536)));
      return ERRNO.SUCCESS;
    },
    proc_exit: (code) => { throw new WasiExit(code); },
    sched_yield: () => ERRNO.SUCCESS,
    fd_prestat_get: (fd, pointer) => {
      const entry = fds.get(fd);
      if (!entry?.preopen) return ERRNO.BADF;
      view().setUint8(pointer, 0); view().setUint32(pointer + 4, encoder.encode(entry.preopen).length, true);
      return ERRNO.SUCCESS;
    },
    fd_prestat_dir_name: (fd, pointer, length) => {
      const entry = fds.get(fd);
      if (!entry?.preopen) return ERRNO.BADF;
      bytes().set(encoder.encode(entry.preopen).subarray(0, length), pointer);
      return ERRNO.SUCCESS;
    },
    fd_fdstat_get: (fd, pointer) => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      const out = view();
      out.setUint8(pointer, entry.kind === "dir" ? FILETYPE.DIRECTORY
        : entry.kind === "file" ? FILETYPE.REGULAR_FILE : FILETYPE.CHARACTER_DEVICE);
      out.setUint16(pointer + 2, entry.append ? FDFLAGS_APPEND : 0, true);
      out.setBigUint64(pointer + 8, 0xffffffffffffffffn, true);
      out.setBigUint64(pointer + 16, 0xffffffffffffffffn, true);
      return ERRNO.SUCCESS;
    },
    fd_filestat_set_times: () => ERRNO.NOSYS,
    fd_sync: (fd) => guard(() => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      if (entry.writable) mounted?.flush?.(entry.mounted);
    }),
    // SQLite (the A2AJ store) asks for these: flags it sets have no effect on these files.
    fd_fdstat_set_flags: (fd) => fds.has(fd) ? ERRNO.SUCCESS : ERRNO.BADF,
    fd_filestat_set_size: (fd, size) => guard(() => {
      const entry = fds.get(fd);
      if (entry?.kind !== "file") return ERRNO.BADF;
      if (!entry.writable) return ERRNO.ACCES;
      mounted.truncate(entry.mounted, Number(size));
    }),
    path_filestat_set_times: () => ERRNO.NOSYS,
    // No file here is a link.
    path_readlink: () => ERRNO.INVAL,
    path_remove_directory: (fd, pointer, length) => guard(() => {
      const target = resolve(fd, pointer, length);
      if (!target) return ERRNO.BADF;
      fs.rmdirSync(target);
    }),
    // A sleep (SQLite waiting out a lock): clock subscriptions wait their time; any other is ready at once.
    poll_oneoff: (input, output, count, eventsPointer) => {
      const subscriptions = Array.from({ length: count }, (_, index) => {
        const at = input + index * 48, data = view();
        return { userdata: data.getBigUint64(at, true), tag: data.getUint8(at + 8),
          timeout: data.getBigUint64(at + 24, true), absolute: (data.getUint16(at + 40, true) & 1) !== 0 };
      });
      const clocks = subscriptions.filter(({ tag }) => tag === 0);
      if (clocks.length === subscriptions.length && clocks.length) {
        const nowNs = BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));
        const wait = Math.min(...clocks.map(({ timeout, absolute }) =>
          Number(absolute ? (timeout > nowNs ? timeout - nowNs : 0n) : timeout) / 1e6));
        if (wait > 0) {
          if (typeof SharedArrayBuffer === "function") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
          else for (const end = performance.now() + wait; performance.now() < end;);
        }
      }
      subscriptions.forEach(({ userdata, tag }, index) => {
        const at = output + index * 32, data = view();
        bytes().fill(0, at, at + 32);
        data.setBigUint64(at, userdata, true);
        data.setUint8(at + 10, tag);
      });
      view().setUint32(eventsPointer, subscriptions.length, true);
      return ERRNO.SUCCESS;
    },
    fd_close: (fd) => guard(() => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      if (entry.kind === "file") {
        if (entry.writable) mounted?.flush?.(entry.mounted);
        if (!entry.mounted) fs.closeSync(entry.handle);
      }
      fds.delete(fd);
    }),
    fd_read: (fd, pointer, count, readPointer) => guard(() => {
      const entry = fds.get(fd);
      if (entry?.kind !== "file") return entry?.kind === "dir" ? ERRNO.ISDIR : ERRNO.BADF;
      const total = readAt(entry, pointer, count, entry.position);
      entry.position += total;
      view().setUint32(readPointer, total, true);
    }),
    fd_pread: (fd, pointer, count, offset, readPointer) => guard(() => {
      const entry = fds.get(fd);
      if (entry?.kind !== "file") return entry?.kind === "dir" ? ERRNO.ISDIR : ERRNO.BADF;
      view().setUint32(readPointer, readAt(entry, pointer, count, Number(offset)), true);
    }),
    fd_seek: (fd, offset, whence, positionPointer) => guard(() => {
      const entry = fds.get(fd);
      if (entry?.kind !== "file") return entry?.kind === "dir" ? ERRNO.ISDIR : ERRNO.BADF;
      const base = [0, entry.position, fileStat(entry).size][whence];
      if (base === undefined || base + Number(offset) < 0) return ERRNO.INVAL;
      entry.position = base + Number(offset);
      view().setBigUint64(positionPointer, BigInt(entry.position), true);
    }),
    fd_filestat_get: (fd, pointer) => guard(() => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      if (entry.kind === "stdio") return ERRNO.NOSYS;
      writeFilestat(pointer, entry.kind === "dir" ? fs.statSync(entry.path) : fileStat(entry));
    }),
    fd_write: (fd, pointer, count, writtenPointer) => guard(() => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      let total = 0;
      for (const { buffer, length } of iovecs(pointer, count)) {
        const chunk = bytes().slice(buffer, buffer + length);
        if (entry.kind === "stdio") { entry.write?.(decoder.decode(chunk).replace(/\n$/, "")); total += length; continue; }
        if (entry.kind !== "file") return ERRNO.BADF;
        if (!entry.writable) return ERRNO.ACCES;
        if (entry.append) entry.position = fileStat(entry).size;
        const written = mounted.write(entry.mounted, chunk, entry.position);
        entry.position += written; total += written;
      }
      view().setUint32(writtenPointer, total, true);
    }),
    fd_readdir: (fd, pointer, length, cookie, usedPointer) => guard(() => {
      const entry = fds.get(fd);
      if (entry?.kind !== "dir") return ERRNO.NOTDIR;
      const names = fs.readdirSync(entry.path, { withFileTypes: true });
      let used = 0;
      for (let index = Number(cookie); index < names.length && used < length; index += 1) {
        const name = encoder.encode(names[index].name);
        const record = new Uint8Array(24 + name.length), out = new DataView(record.buffer);
        out.setBigUint64(0, BigInt(index + 1), true);
        out.setBigUint64(8, 0n, true);
        out.setUint32(16, name.length, true);
        out.setUint8(20, names[index].isDirectory() ? FILETYPE.DIRECTORY : FILETYPE.REGULAR_FILE);
        record.set(name, 24);
        const take = Math.min(record.length, length - used);
        bytes().set(record.subarray(0, take), pointer + used);
        used += take;
      }
      view().setUint32(usedPointer, used, true);
    }),
    path_filestat_get: (fd, _flags, pointer, length, statPointer) => guard(() => {
      const target = resolve(fd, pointer, length);
      if (!target) return ERRNO.BADF;
      writeFilestat(statPointer, mountedStat(target));
    }),
    path_create_directory: (fd, pointer, length) => guard(() => {
      const target = resolve(fd, pointer, length);
      if (!target) return ERRNO.BADF;
      fs.mkdirSync(target);
    }),
    path_rename: () => ERRNO.NOSYS,
    path_unlink_file: () => ERRNO.NOSYS,
    path_open: (fd, _dirflags, pointer, length, oflags, rightsBase, _inheriting, fdflags, openedPointer) => guard(() => {
      const target = resolve(fd, pointer, length);
      if (!target) return ERRNO.BADF;
      let stat = null;
      try { stat = fs.statSync(target); } catch (error) { if (error?.code !== "ENOENT") throw error; }
      const write = (BigInt(rightsBase) & RIGHT_FD_WRITE) !== 0n;
      if (mounted?.size(target) !== undefined) {
        if (oflags & OFLAGS.DIRECTORY) return ERRNO.NOTDIR;
        const canWrite = !!mounted.writable?.(target);
        if (!canWrite && (write || oflags & OFLAGS.TRUNC)) return ERRNO.ACCES;
        if (oflags & OFLAGS.CREAT && oflags & OFLAGS.EXCL) return ERRNO.EXIST;
        if (canWrite && (oflags & OFLAGS.TRUNC)) mounted.truncate(target, 0);
        fds.set(nextFd, { kind: "file", mounted: target, position: 0, append: !!(fdflags & FDFLAGS_APPEND), writable: canWrite });
      } else if (stat?.isDirectory() || oflags & OFLAGS.DIRECTORY) {
        if (!stat) return ERRNO.NOENT;
        if (!stat.isDirectory()) return ERRNO.NOTDIR;
        if (oflags & OFLAGS.CREAT && oflags & OFLAGS.EXCL) return ERRNO.EXIST;
        if (write || oflags & OFLAGS.TRUNC) return ERRNO.ISDIR;
        fds.set(nextFd, { kind: "dir", path: target });
      } else {
        if (write || (oflags & (OFLAGS.CREAT | OFLAGS.TRUNC))) return ERRNO.ACCES;
        if (!stat) return ERRNO.NOENT;
        fds.set(nextFd, { kind: "file", handle: fs.openSync(target, "r"), position: 0, append: false });
      }
      view().setUint32(openedPointer, nextFd, true);
      nextFd += 1;
    }),
  };
  return {
    imports: { wasi_snapshot_preview1: imports, authorities: { send } },
    /** Close the files an abandoned instance left open. */
    close() {
      for (const [fd, entry] of fds) if (entry.kind === "file" && !entry.mounted) {
        try { fs.closeSync(entry.handle); } catch { /* already closed */ }
        fds.delete(fd);
      }
    },
    /** Bind the instance's memory; the engine is a reactor with no start function. An instance whose memory is already
     *  a warmed engine's (the whole memory of an engine of this module, taken between two of its calls) runs no
     *  constructors: they ran in the engine that memory was taken from, and it is that engine as it then was. */
    initialize(instance, warmed = false) { ({ exports } = instance); memory = exports.memory; if (!warmed) exports._initialize?.(); },
    /** One engine call (`call`) that waits on no request: `replies` holds those its earlier makings waited for, and is
     *  the caller's to keep between them. Returns what it returned and, where it began a request, the promise of that
     *  reply, after which the call is made again and what this one returned dropped. */
    pass(replies, call) {
      const made = passing = { replies, taken: new Map(), waiting: null };
      try { return { reply: call(), waiting: made.waiting }; } finally { passing = null; }
    },
  };
}
