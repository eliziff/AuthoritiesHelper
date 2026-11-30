// Zero-dependency FIPS 180-4 SHA-256 for the browser runtime (replaces backend/src/lib/hash.ts).
import { asBytes, bytesToBase64, bytesToHex, utf8ToBytes } from "../../../shared/bytes.mjs";
import { canonicalJson } from "../../../shared/canonical-json.mjs";

export { canonicalJson };

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rrot = (x, n) => (x >>> n) | (x << (32 - n));
const W = new Uint32Array(64);

function compress(h, view, offset) {
  for (let i = 0; i < 16; i += 1) W[i] = view.getUint32(offset + i * 4, false);
  for (let i = 16; i < 64; i += 1) {
    const s0 = rrot(W[i - 15], 7) ^ rrot(W[i - 15], 18) ^ (W[i - 15] >>> 3);
    const s1 = rrot(W[i - 2], 17) ^ rrot(W[i - 2], 19) ^ (W[i - 2] >>> 10);
    W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
  }
  let [a, b, c, d, e, f, g, hh] = h;
  for (let i = 0; i < 64; i += 1) {
    const S1 = rrot(e, 6) ^ rrot(e, 11) ^ rrot(e, 25), ch = (e & f) ^ (~e & g);
    const temp1 = (hh + S1 + ch + K[i] + W[i]) | 0;
    const S0 = rrot(a, 2) ^ rrot(a, 13) ^ rrot(a, 22), maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (S0 + maj) | 0;
    hh = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = b; b = a; a = (temp1 + temp2) | 0;
  }
  h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
  h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
}

export function createSha256() {
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const block = new Uint8Array(64), blockView = new DataView(block.buffer);
  let blockLen = 0, totalBytes = 0;
  return {
    update(value) {
      const chunk = typeof value === "string" ? utf8ToBytes(value) : asBytes(value);
      totalBytes += chunk.byteLength;
      let offset = 0;
      if (blockLen > 0) {
        const take = Math.min(64 - blockLen, chunk.byteLength);
        block.set(chunk.subarray(0, take), blockLen);
        blockLen += take; offset += take;
        if (blockLen === 64) { compress(h, blockView, 0); blockLen = 0; }
      }
      if (chunk.byteLength - offset >= 64) {
        const full = (chunk.byteLength - offset) & ~63;
        const view = new DataView(chunk.buffer, chunk.byteOffset + offset, full);
        for (let at = 0; at < full; at += 64) compress(h, view, at);
        offset += full;
      }
      if (offset < chunk.byteLength) {
        block.set(chunk.subarray(offset), 0);
        blockLen = chunk.byteLength - offset;
      }
      return this;
    },
    digestBytes() {
      const state = new Uint32Array(h), pad = new Uint8Array(block), padView = new DataView(pad.buffer);
      let len = blockLen;
      const bitLen = totalBytes * 8;
      pad[len++] = 0x80;
      if (len > 56) { pad.fill(0, len); compress(state, padView, 0); len = 0; }
      pad.fill(0, len, 56);
      padView.setUint32(56, Math.floor(bitLen / 0x100000000), false);
      padView.setUint32(60, bitLen >>> 0, false);
      compress(state, padView, 0);
      const out = new Uint8Array(32), ov = new DataView(out.buffer);
      for (let i = 0; i < 8; i += 1) ov.setUint32(i * 4, state[i], false);
      return out;
    },
    digest() { return bytesToHex(this.digestBytes()); },
  };
}

const sha256Bytes = (value) => createSha256().update(value).digestBytes();

export const sha256 = (value) => bytesToHex(sha256Bytes(value));
export const sha256Base64Url = (value) => bytesToBase64(sha256Bytes(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
export const canonicalJsonSha256 = (value) => sha256(canonicalJson(value));
export function deterministicUuid(value) {
  const hex = sha256(value);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
