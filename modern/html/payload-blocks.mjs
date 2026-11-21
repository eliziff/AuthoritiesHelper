// A single-file page's payload is data, never script: each large string goes in a data element after the page's
// scripts, which the browser neither compiles nor runs, and the page's script carries the payload's shape, naming each
// element (`{ "#": index }`); a string is read from its element when first used.

/** The payload's shape (JSON) and its data elements, for the build to write after the page's scripts. */
export function payloadBlocks(payload) {
  const blocks = [];
  const shape = JSON.stringify(payload, (_key, value) =>
    typeof value === "string" && value.length > 1024 ? { "#": blocks.push(value) - 1 } : value);
  return { shape, html: blocks.map((block, index) =>
    `<script type="text/plain" id="authorities-payload-${index}">${block}</script>`).join("\n") };
}

const read = new Map();
const block = (index) => {
  if (!read.has(index)) {
    const element = document.getElementById(`authorities-payload-${index}`);
    read.set(index, element.textContent);
    element.remove();
  }
  return read.get(index);
};
/** A string the page read once and has finished with: its copy is dropped (the engine's is 21 MB of base64). */
export const spent = (text) => { for (const [index, value] of read) if (value === text) read.delete(index); };
/** The payload a shape names, each of its strings read from its element where first used. */
export const lazy = (value) => !value || typeof value !== "object" ? value : "#" in value ? block(value["#"])
  : new Proxy(value, { get: (target, key) => lazy(target[key]) });
