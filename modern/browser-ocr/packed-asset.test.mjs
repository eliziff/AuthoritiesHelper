import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { decodeBase122, encodeBase122, inflateAsset } from "./packed-asset.mjs";

test("standalone and served compressed assets produce identical bytes", async () => {
  const source = "Clockwork leaves turn toward the sun.\n".repeat(100);
  const packed = gzipSync(source);
  assert.equal(await (await inflateAsset(packed.toString("base64"))).text(), source);
  assert.equal(await (await inflateAsset(encodeBase122(packed))).text(), source);
  assert.equal(await (await inflateAsset({ url: `data:application/octet-stream;base64,${packed.toString("base64")}` })).text(), source);
});

test("base122 round-trips all byte patterns and avoids HTML-unsafe ASCII", () => {
  for (let len = 0; len <= 32; len += 1) {
    const raw = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) raw[i] = (i * 173 + len * 37) & 0xff;
    const encoded = encodeBase122(raw);
    assert.ok(!/[\0\n\r&<\\]/u.test(encoded));
    assert.deepEqual(decodeBase122(encoded), raw);
  }
  const allIllegal = new Uint8Array([0, 0, 10, 13, 38, 60, 92, 0, 255, 0]);
  assert.deepEqual(decodeBase122(encodeBase122(allIllegal)), allIllegal);
});

test("missing served assets reject before decompression", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("Missing", { status: 404 });
  try { await assert.rejects(inflateAsset({ url: "https://assets.invalid/missing.gz" }), /404/); }
  finally { globalThis.fetch = original; }
});
