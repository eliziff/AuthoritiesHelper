import fs from "./node/fs.mjs";

// Browser composition of the same PDF preparation operation.
// Provider files are embedded assets, never native filesystem paths.
export function profileFor(provider, layout, doc) {
  if (layout === true) throw new Error('The browser package does not include PPDoc layout.');
  const structure = doc !== false && fs.existsSync('/doc/doc.safetensors')
    ? { structure: { provider: 'doc', settings: { model_pack: '/doc' } } } : {};
  if (provider == null) return structure;
  if (provider !== 'indra') throw new Error('This package includes Indra OCR.');
  return { ocr: { provider, settings: {} }, ...structure };
}
