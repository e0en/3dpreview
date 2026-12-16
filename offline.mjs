import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
const paths = readdirSync("dist", { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && e.name !== "sw.js" && e.name !== "_headers")
  .map((e) =>
    (e.parentPath + "/" + e.name).slice(4).replace(/^\/index\.html$/, "/"),
  );
const hash = createHash("sha256");
for (const p of paths)
  hash
    .update(p)
    .update(readFileSync(p === "/" ? "dist/index.html" : "dist" + p));
const key = "print-preview-" + hash.digest("hex").slice(0, 16);
writeFileSync(
  "dist/sw.js",
  `
const key=${JSON.stringify(key)}
const paths=${JSON.stringify(paths)}
self.addEventListener('install', e => e.waitUntil(caches.open(key).then(c=>c.addAll(paths)).then(()=>self.skipWaiting())))
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k.startsWith('print-preview-')&&k!==key).map(k=>caches.delete(k)))).then(()=>clients.claim())))
self.addEventListener('fetch',e=>{
 const url=new URL(e.request.url)
 const path=['/index.html','/preview/'].includes(url.pathname)?'/':url.pathname
 if(e.request.method!=='GET'||url.origin!==location.origin||!paths.includes(path))return
 if(e.request.mode==='navigate'&&path==='/'){
   e.respondWith(fetch(e.request).then(r=>{if(!r.ok)throw Error();return r}).catch(()=>caches.match(path)))
   return
 }
 e.respondWith(caches.open(key).then(c=>c.match(path)).then(r=>r||fetch(e.request)))
})
`,
);
