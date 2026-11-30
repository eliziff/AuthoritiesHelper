// The journals database and its search index as a runtime's "mount-store" operation takes them, the page's
// (local-stores.mjs) and a desktop program's (../webview/native-stores.mjs) alike.
import { setConfiguredStorePath } from "./browser-stores.mjs";
import { journalLegalSourceProvider } from "../../../backend/src/lib/legalSources/journal";

const JOURNALS_SEARCH = "/stores/journals/public_endpoint-search.sqlite";
const journals = { database: null, search: null, at: null };

/** Reads `file` as the journals database ("journals") or its search index ("journals-search"); null stops reading it. */
export function mountJournals(store, file, { mountFile, indexSource }) {
  // Connections and articles kept from the previous files must not answer for these.
  journalLegalSourceProvider.closeDatabases();
  journals[store === "journals-search" ? "search" : "database"] = file;
  if (journals.at) mountFile(journals.at, null);
  mountFile(JOURNALS_SEARCH, journals.search);
  // The database is read only with the index built from it: without one, each search reads the whole database, which
  // takes minutes in a page. It is read at the path the index records, and stats as its file, as the provider checks.
  const recorded = journals.database && journals.search ? indexedSource(journals.database, indexSource) : "";
  journals.at = recorded || null;
  if (journals.at) {
    mountFile(journals.at, journals.database);
    setConfiguredStorePath("MIKE_PUBLIC_ENDPOINT_DB", recorded);
  } else setConfiguredStorePath("MIKE_PUBLIC_ENDPOINT_DB", null);
  setConfiguredStorePath("MIKE_PUBLIC_ENDPOINT_FTS_DB", journals.search ? JOURNALS_SEARCH : null);
  return { data: null };
}

/** The path the index records for the database it was built from, when `database` is that file (its size and
 *  modification time); otherwise "". */
function indexedSource(database, indexSource) {
  try {
    const meta = indexSource(JOURNALS_SEARCH);
    return typeof meta?.sourcePath === "string" && meta.sourceSize === String(database.size)
      && meta.sourceMtimeMs === String(Math.trunc(database.lastModified)) ? meta.sourcePath : "";
  } catch { return ""; }
}
