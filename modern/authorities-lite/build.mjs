import fs from 'node:fs';import path from 'node:path';import {build} from 'esbuild';import crypto from 'node:crypto';import {execFileSync} from 'node:child_process';import {withContentSecurityPolicy} from '../html/content-policy.mjs';import {payloadBlocks} from '../html/payload-blocks.mjs';import {DEFAULT_SERVICE_URL} from '../provider-pdf-service.mjs';
import { browserOcrAssets } from '../browser-ocr/package.mjs';
import { gzipSync } from 'node:zlib';
import { browserRuntime } from '../html/runtime-bundle.mjs';
import { sharedContractSource, localOnly } from '../scripts/authorities-package/bundle.mjs';
const root=path.resolve(import.meta.dirname,'..'),folder=path.join(root,'authorities-lite'),out=path.join(root,'dist','authorities-lite');
fs.mkdirSync(out,{recursive:true});fs.mkdirSync(path.join(folder,'vendor'),{recursive:true});
const beaver=path.resolve(root,'../..');
const built=profile=>path.join(beaver,`native/legal-structure-node/target/wasm32-wasip1/${profile}/legal_structure_node-lite.wasm`);
const stamp=file=>fs.statSync(file,{throwIfNoEntry:false})?.mtimeMs||0;
const engine=stamp(built('release'))>=stamp(built('iterate'))?built('release'):built('iterate');
if(!fs.existsSync(engine))throw new Error('Browser engine missing. Run node html/build-engine.mjs --lite from modern first.');
const read=p=>fs.readFileSync(path.join(root,p),'utf8');
const ocr=await browserOcrAssets(),assets={gzip:[]};
// Every asset goes in gzipped where that is smaller (browser-ocr/assets.mjs inflates the ones asked for).
const raw={...Object.fromEntries(Object.entries(ocr).map(([name,value])=>[name,Buffer.from(value,'base64')])),
  structure:fs.readFileSync(engine),pdfWorker:fs.readFileSync(path.join(root,'vendor/runtime/dist/pdf.worker.min.mjs'))};
for(const [name,bytes]of Object.entries(raw)){const packed=gzipSync(bytes,{level:9});
  if(packed.length<bytes.length){assets[name]=packed.toString('base64');assets.gzip.push(name);}else assets[name]=bytes.toString('base64');}
// Tailwind compiles the Beaver-styled interface into one inline stylesheet.
execFileSync(process.execPath,[path.join(root,'node_modules/@tailwindcss/cli/dist/index.mjs'),'-i',path.join(folder,'styles.css'),'-o',path.join(folder,'vendor/styles.css'),'--minify'],{stdio:'inherit'});
const styles=read('authorities-lite/vendor/styles.css').replaceAll('</style','<\\/style');
const browserOptions={bundle:true,platform:'browser',target:'chrome120',minify:true,write:false,legalComments:'inline',metafile:true,
inject:[path.join(root,'html/node/globals.mjs')],plugins:[sharedContractSource,localOnly,browserRuntime()],
alias:{react:path.join(root,'node_modules/react'),'react-dom':path.join(root,'node_modules/react-dom'),'pdf-lib':path.join(root,'node_modules/pdf-lib')},define:{'process.env.NODE_ENV':'"production"'}};
const parser=await build({...browserOptions,entryPoints:[path.join(root,'html/parse-worker.mjs')],format:'iife'});
const app=await build({...browserOptions,entryPoints:[path.join(folder,'app.jsx')],format:'esm',jsx:'automatic',
define:{...browserOptions.define,__PARSE_WORKER__:JSON.stringify(parser.outputFiles[0].text)}});
const inline=app.outputFiles[0].text.replaceAll('</script','<\\/script');
// The assets are data, never script (html/payload-blocks.mjs): the page names them, the app reads each when first used.
const payload=payloadBlocks(assets);
const bundle=`<script>globalThis.AUTHORITIES_ASSETS=${payload.shape}</script><script type="module">${inline}</script>${payload.html}`;
// The page reaches A2AJ and the publisher PDF service alone (client.mjs).
const html=withContentSecurityPolicy(read('authorities-lite/index.html').replace('<!--STYLES-->',()=>styles).replace('<!--BUNDLE-->',()=>bundle),['https://api.a2aj.ca',new URL(DEFAULT_SERVICE_URL).origin]);
fs.writeFileSync(path.join(out,'Authorities-lite.html'),html);
const worker=await build({metafile:true,entryPoints:[path.join(folder,'worker.mjs')],bundle:true,format:'esm',platform:'browser',target:'es2022',outfile:path.join(out,'worker.mjs'),legalComments:'inline'});
fs.copyFileSync(path.join(folder,'wrangler.jsonc'),path.join(out,'wrangler.jsonc'));
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const sources={integration:'MIT',sources:Object.fromEntries([...new Set([...Object.keys(app.metafile.inputs),...Object.keys(parser.metafile.inputs),...Object.keys(worker.metafile.inputs)])].sort().map(file=>[path.relative(beaver,path.resolve(file)).replaceAll('\\','/'),hash(fs.readFileSync(file))])),assets:Object.fromEntries(Object.entries(raw).map(([name,bytes])=>[name,hash(bytes)]))};
fs.writeFileSync(path.join(out,'SOURCES.json'),JSON.stringify(sources,null,2));
fs.writeFileSync(path.join(out,'OCR-NOTICES.json'),Buffer.from(ocr.packageNotice,'base64'));
for(const file of ['README.md','VALIDATION.md','THIRD_PARTY_NOTICES.md'])if(fs.existsSync(path.join(folder,file)))fs.copyFileSync(path.join(folder,file),path.join(out,file));
fs.appendFileSync(path.join(out,'THIRD_PARTY_NOTICES.md'),'\n'+fs.readFileSync(path.join(beaver,'common-law-cite/crates/legal-citations/NOTICE'),'utf8'));
console.log(`Built ${path.join(out,'Authorities-lite.html')} (${Buffer.byteLength(html)} bytes) plus standalone worker.mjs`);
