// Standalone pages carry base122 (~14% overhead) or base64; packaged hosts serve compressed bytes on demand.
// Illegal 7-bit ASCII bytes avoided inside <script type="text/plain">: NUL, LF, CR, '&', '<', '\'.
const ILLEGAL = [0, 10, 13, 38, 60, 92];
const SHORT = 7;

export function encodeBase122(bytes) {
  const chunks = ["~"], buf = [];
  let bit = 0, byte = 0;
  const next7 = () => {
    if (byte >= bytes.length) return -1;
    const first = (bytes[byte] << bit) & 0xfe;
    if (bit <= 1) { bit += 7; if (bit === 8) { bit = 0; byte += 1; } return first >> 1; }
    byte += 1;
    const second = byte < bytes.length ? bytes[byte] >> (8 - bit) : 0;
    bit -= 1;
    return ((first | second) >> 1) & 0x7f;
  };
  const push = (code) => {
    buf.push(code);
    if (buf.length >= 8192) chunks.push(String.fromCharCode(...buf.splice(0)));
  };
  for (;;) {
    const bits = next7();
    if (bits < 0) break;
    const bad = ILLEGAL.indexOf(bits);
    if (bad < 0) { push(bits); continue; }
    const next = next7();
    if (next < 0) { push(0x0080 + (SHORT << 7) + bits); break; }
    push(0x0080 + (bad << 7) + next);
  }
  if (buf.length) chunks.push(String.fromCharCode(...buf));
  return chunks.join("");
}

export function decodeBase122(text) {
  // Self-contained: serialized into the unpacker worker via `.toString()`.
  const ILLEGAL = [0, 10, 13, 38, 60, 92], SHORT = 7;
  const start = text.startsWith("~") ? 1 : 0;
  const maxBytes = Math.floor((text.length - start) * 1.75) + 1;
  let out = new Uint8Array(Math.min(maxBytes, Math.ceil((text.length - start) * 0.95) + 32));
  let len = 0, cur = 0, bits = 0;
  const push7 = (val) => {
    val <<= 1;
    cur |= val >>> bits;
    bits += 7;
    if (bits >= 8) {
      if (len >= out.length) {
        const grown = new Uint8Array(maxBytes);
        grown.set(out);
        out = grown;
      }
      out[len++] = cur;
      bits -= 8;
      cur = (val << (7 - bits)) & 0xff;
    }
  };
  for (let i = start; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c > 127) {
      const v = c - 0x0080;
      const idx = v >> 7;
      if (idx !== SHORT) push7(ILLEGAL[idx]);
      push7(v & 0x7f);
    } else {
      push7(c);
    }
  }
  return out.subarray(0, len);
}

export async function inflateAsset(value) {
  let stream;
  if (typeof value === "string") {
    const bytes = value.startsWith("~") ? decodeBase122(value)
      : Uint8Array.fromBase64 ? Uint8Array.fromBase64(value) : Uint8Array.from(atob(value), c => c.charCodeAt(0));
    // Read as they are: a Blob of them is a second copy (the engine's, 16 MB) kept until the browser next collects.
    stream = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
  } else {
    const response = await fetch(value.url);
    if (!response.ok) throw new Error(`Application asset failed (${response.status}).`);
    stream = response.body;
  }
  return new Response(stream.pipeThrough(new DecompressionStream("gzip")));
}
