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
(${receiveShares.toString()})();
const key=${JSON.stringify(key)}
const paths=${JSON.stringify(paths)}
self.addEventListener('install', e => e.waitUntil(caches.open(key).then(c=>c.addAll(paths)).then(()=>self.skipWaiting())))
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k.startsWith('print-preview-')&&k!==key).map(k=>caches.delete(k)))).then(()=>clients.claim())))
self.addEventListener('fetch',e=>{
 const url=new URL(e.request.url)
 const path=['/index.html','/preview/'].includes(url.pathname)?'/':url.pathname.endsWith('/') && url.pathname!=='/' ? url.pathname+'index.html' : url.pathname
 if(e.request.method!=='GET'||url.origin!==location.origin||!paths.includes(path))return
 if(e.request.mode==='navigate'&&path==='/'){
   if(url.searchParams.has('share')){e.respondWith(caches.open(key).then(c=>c.match('/')));return}
   e.respondWith(fetch(e.request).then(r=>{if(!r.ok)throw Error();return r}).catch(()=>caches.match(path)))
   return
 }
 e.respondWith(caches.open(key).then(c=>c.match(path)).then(r=>r||fetch(e.request)))
})
`,
);

// Inserted into the generated worker. Keep each share in memory only until
// the redirected window claims it, including when the app starts offline.
function receiveShares() {
  const pending = new Map();
  self.addEventListener("fetch", (event) => {
    const { request } = event;
    const url = new URL(request.url);
    if (
      url.origin !== self.location.origin ||
      url.pathname !== "/share" ||
      request.method !== "POST"
    )
      return;
    const id = crypto.randomUUID();
    const file = request
      .formData()
      .then((data) => {
        const files = data.getAll("model");
        return files.length === 1 && files[0] instanceof File ? files[0] : null;
      })
      .catch(() => null);
    event.waitUntil(
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve();
        }, 60000);
        pending.set(id, {
          file,
          release() {
            clearTimeout(timer);
            pending.delete(id);
            resolve();
          },
        });
      }),
    );
    event.respondWith(
      file.then(() => Response.redirect(new URL("/?share=" + id, url), 303)),
    );
  });
  self.addEventListener("message", (event) => {
    if (event.data?.type !== "claim-share" || !event.ports[0]) return;
    const item = pending.get(event.data.id);
    item?.release();
    event.waitUntil(
      Promise.resolve(item?.file).then((file) =>
        event.ports[0].postMessage(file ?? null),
      ),
    );
  });
}
