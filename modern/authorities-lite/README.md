# Authorities-lite — local HTML + legal-source Worker

Paste citation/pinpoint instructions, acquire original PDFs, locate passages, review highlights, and export editable annotated PDFs. This prototype does not change Beaver Authorities or the original OCR application.

## Open the application

Download `Authorities-lite.html` from the latest `authorities-lite-v*` GitHub release (its only file; the Release workflow builds and publishes it from an `authorities-lite-v*` tag or a manual run). Authorities-lite is distinct from the full Authorities app, released as `Authorities.html` under `authorities-v*`, and open it in current desktop Chrome or Edge. The parser, quality OCR model, PDF.js workers/viewer and PDF writer are embedded. Uploaded-PDF processing needs no installation, account, local server or runtime download.

Paste instructions. **Find PDFs & highlight** resolves through A2AJ and retrieves original publisher PDFs through the configured Worker. CanLII is never automatically fetched: its direct PDF links and batch/per-row upload are the fallback. A PDF uploaded on a row is taken as given; one dropped on the list goes to the authority whose citation it opens with, or becomes its own entry.

Review always shows the physical **PDF** page control and shows a separate **Printed** page control when a label is known. Repeated printed labels offer their physical PDF page choices; a single known match also asks for confirmation when other PDF pages lack detected labels. Unknown labels remain blank. Reporter-page pinpoints navigate to a uniquely mapped PDF page for manual passage review, never to a guessed physical page. Review also provides text-selection and area highlighting, colour/opacity, delete, undo/redo. Scans use measured line geometry rather than invented word boxes. Export writes unlocked `/Highlight` annotations with `/QuadPoints` and printable appearances, not flattened page rectangles. **Download all** includes acquired, checked records; unresolved sources are not fabricated.

**Auto-fetch from folder** watches the folder Chrome or Edge saves into, such as `Downloads\Authorities` (the browsers will not share Downloads, Desktop, Documents or the home folder themselves). The folder is kept for the next visit; when Chrome asks for access again, the next click explains it in a short dialog before Chrome's own prompt. While the tab is open the folder is read every two seconds and whenever the tab is come back to; click **Watching <folder>** to stop. Each new top-level PDF up to 100 MiB is read for its first two pages' own text, never rendered or recognized, and goes to the authority still without a PDF whose opening citation it carries, else to the one whose A2AJ text it agrees with exactly (a majority of its 12-word opening phrases, two of them unique among the authorities waiting). A scan goes by a CanLII or S.C.R. file name alone, and an ambiguous file stays unbound. It never replaces a PDF. A CanLII PDF for a case not in the pasted list is added as its own authority, unless **Only auto-fetch cases from pasted list** is ticked under the gear beside the button. The matcher is Beaver's `shared/folder-pdf-match.mjs`, the one both apps use; the builder imports that source directly. Firefox and Safari have no folder-watching API, so there the button does a one-time folder upload. To print three copies, open the exported PDFs in Acrobat, select **Document and Markups**, and set three copies in the print dialog.

When the Worker cannot bring a publisher's original, the row says why: the publisher blocked the automatic download, or the download service does not serve this page's address (any copy other than the downloaded file or the published page). **Open publisher** then opens the decision's PDF where its address is known (the S.C.C.'s own route, or a PDF the Worker names) and the decision's page otherwise, never a CAPTCHA page: the browser's clearance does not reach the Worker. Download the PDF in the browser and let the folder pick it up, or upload it. **Find PDFs & highlight** asks again for every authority still without a PDF. During a batch, other requests to a blocked publisher pause while other publishers continue.

## Cloudflare setup

The package's `worker.mjs` is already a single bundled ES module: no npm imports, database, storage, OCR service or model binding is needed. The deployed Worker is `quiet-wildflower-ab0d` in the Cloudflare account with the `authorities-lite.workers.dev` subdomain.

From `modern/authorities-lite`, sign into that account and deploy the checked-in configuration:

```sh
npx wrangler login --device
npx wrangler whoami
npx wrangler deploy --config wrangler.jsonc
```

Check `https://quiet-wildflower-ab0d.authorities-lite.workers.dev/health`. If deploying to another account or Worker, update its name in `wrangler.jsonc` and `DEFAULT_SERVICE_URL` in `../provider-pdf-service.mjs` before rebuilding both standalone apps. End users configure nothing.

The source tree also provides `POST /source` for networked full Authorities and ALR:
CourtListener and GovInfo API reads and approved API-provider PDFs. It rejects
redirects and challenges rather than routing around them, and never reads CanLII.
The endpoint was deployed
on October 13, 2026; live GovInfo retrieval and CORS boundary checks passed.
Repository and HTML builds do not deploy Worker changes.

There is deliberately no application secret. The endpoint is public but narrowly constrained to approved public legal-publisher hosts and paths; a shared secret distributed to browser clients would not be secret. Do not put Cloudflare account credentials or API tokens in the HTML. No account is created, paid plan enabled, or public deployment performed by the repository build.

End users run no CLI or local server. The Worker-only deployment does not need Rust and does not host the HTML. Cloudflare's current [Wrangler login](https://developers.cloudflare.com/workers/wrangler/commands/general/#login) and [deploy](https://developers.cloudflare.com/workers/wrangler/commands/workers/#deploy) instructions cover the two administrator commands.

### Cost and limits

Workers Free currently permits 100,000 requests/day and 10 ms CPU/request. Network waiting is distinct from CPU. This implementation uses no R2, KV, database or Workers AI. Deployed Free-plan CPU use has not been measured; verify it before promising a zero-cost production service. No paid account changes are automated.

Official pricing and limits: https://developers.cloudflare.com/workers/platform/pricing/ ; https://developers.cloudflare.com/workers/platform/limits/ .

## Retrieval and privacy boundary

Publisher URL candidates and folder matching import Beaver's owning source directly,
as do PDF annotations, page binding and navigation. Build from the combined checkout;
first-party source revisions and copied distribution files need no synchronization.
From Beaver's root, bootstrap `legal-pdf-parser`, `legal-structure`, `common-law-cite`
and `legal-browser-ocr`, then run in `AuthoritiesHelper/modern`:

```sh
npm ci
npm run prepare:lite
npm run build:lite-engine
npm run build:lite
```

Prepare downloads only the checksum-verified OCR model/runtime. Compile the engine
again only after Rust changes; ordinary Lite assembly reuses it. Citation aliases
and CanLII targets come directly from the engine's maintained registry; Lite keeps
no second alias table. `SOURCES.json` records the bundled source and asset hashes.
The page compresses OCR assets and inflates only those its selected CPU/GPU
backend needs, using the same asset loader as full Authorities.

The Worker accepts only approved A2AJ publisher hosts and decision/PDF paths over HTTPS. Every redirect is checked before following, stays on the publisher's origin, and carries no client authorization/cookies upstream. Publisher-owned controls identify the original PDF; the response must have an accepted media type and `%PDF-` signature. Source HTML is limited to 2 MB, PDFs to 100 MiB, redirects to five and duration to 60 seconds. PDF bytes stream through the Worker rather than being buffered in full.

Endpoints: `GET /health`, `GET /pdf?source=<publisher URL>`, `POST /source`, and OPTIONS. The source bridge accepts a bounded provider lookup, validates its exact HTTPS host/path and method, and sends no browser cookies upstream. JSON is limited to 64 MiB, PDFs to 100 MiB and duration to 30 seconds. Every response, including unexpected failures, carries the CORS headers so the app shows the real error instead of "Failed to fetch". Default CORS origins are `null` for local files, `https://eliziff.github.io`, and the service's own origin. Set `ALLOWED_ORIGINS` to add a different hosted app. CORS is not authentication. The endpoint is intentionally public; an optional Cloudflare `RATE_LIMITER` binding is supported but not provisioned.

Only citations are sent to A2AJ. PDF acquisition sends public publisher URLs to the Worker. A networked ALR source lookup also sends its public citation/API lookup and an optional CourtListener or GovInfo key through `/source`; the bridge forwards the key only to its owning API. It sees the request IP and public source response. Your pasted instructions, uploaded PDFs, OCR and annotations are not uploaded to this service. The code writes no application storage/logs, returns `Cache-Control: no-store`, and disables configured Workers observability. That does not assert that infrastructure providers retain no operational records.

## Scope and verification

PDF extraction, structure, paragraph geometry and printed pagination use the same Rust engine as full Authorities. PDF.js draws the original and its selection layer. Native extraction of the opening two pages supplies folder matching, including vertical margin stamps. Large WASM instances start asynchronously; the existing PDF worker pool performs full parses with an in-memory cache. OCR delegates to Legal Browser OCR's embedding API, shared browser pipeline and default resolution. Prepare resolves its latest checksum-verified release assets. No LLM is required. The Indra weights retain their modified OpenRAIL terms and use restrictions, embedded in the page and copied to `OCR-NOTICES.json` alongside the build.

Ambiguous paragraphs/items remain visible findings. A reporter-page pinpoint opens its uniquely mapped PDF page when known, but the user still marks the intended passage; unknown or duplicate labels do not become physical page guesses. Poor scans, complex columns, encrypted PDFs or unreadable first-page identities may require a different source or manual adjustment. Recognition can lose paragraph brackets; an uncertain address remains unlocated. Per-file limits do not guarantee that an arbitrarily large batch fits device memory.

Independent PDF annotation editing is not manual Acrobat certification.

Local engine checks use `node --import tsx --test authorities-lite/domain.test.mjs`
after `node html/build-engine.mjs --lite --release`. The browser workflow is
`node --import tsx test-authorities-lite-browser.mjs HTML PDF SCREENSHOT`;
its `LITE_TEST_CITATION`, `LITE_TEST_PAGE` and `LITE_TEST_PRINTED` select the source
reading, and `LITE_TEST_AUTO=1` requires every requested passage to be located.
These focused checks do not establish complete parser or historical corpus parity.

Components and models retain their licences and notices in `THIRD_PARTY_NOTICES.md`
and `OCR-NOTICES.json`. Corresponding source:
https://github.com/eliziff/AuthoritiesHelper/tree/main/modern/authorities-lite .
