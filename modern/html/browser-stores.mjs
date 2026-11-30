// Browser port for backend/src/lib/legalDataPath.ts: local SQLite store paths and stat checks over mounted-files/wasi-fs.
import { existsSync, statSync } from "./wasi-fs.mjs";

const storeOverrides = new Map();
let chosenA2AJStore = null;
const runEnds = new Set();

export const legalProviderDatabase = (provider, filename) => `/stores/${provider}/${filename}`;
export function setConfiguredStorePath(envVar, filename) {
  if (filename === null) storeOverrides.delete(envVar);
  else storeOverrides.set(envVar, filename);
}
export function configuredStorePath(envVar, provider, filename) {
  if (storeOverrides.has(envVar)) return storeOverrides.get(envVar) ?? null;
  return provider && filename ? legalProviderDatabase(provider, filename) : null;
}
export const pdfCacheDirectory = () => "/legalpdf-cache";
export function useA2AJStore(filename) { chosenA2AJStore = filename; }
export const a2ajStorePath = () => chosenA2AJStore || legalProviderDatabase("a2aj", "a2aj.sqlite");

export const onSqliteRunEnd = (end) => { runEnds.add(end); };
export const inSqliteRun = () => false;
export async function withSqliteRun(work) {
  try { return await work(); }
  finally { if (__LOCAL_STORES__) for (const end of runEnds) end(); }
}

export const storeExists = (filename) => __LOCAL_STORES__ && existsSync(filename);
export function storeStat(filename) {
  if (!__LOCAL_STORES__) return undefined;
  try { return statSync(filename); } catch { return undefined; }
}
