import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isIPv4 } from "node:net";
import { join, extname } from "node:path";

const host = process.argv[2];
if (
  !isIPv4(host) ||
  !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
) {
  throw new Error(
    "Pass the LAN IPv4 address of this computer, e.g. npm run lan -- 192.168.0.130",
  );
}
const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".txt": "text/plain",
  ".webmanifest": "application/manifest+json",
};
const files = new Map();
for (const entry of readdirSync("dist", {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile()) continue;
  const path = join(entry.parentPath, entry.name);
  files.set(path.slice("dist".length), readFileSync(path));
}
if (!files.has("/index.html")) throw Error("Run npm run build first.");
const dir = mkdtempSync(join(tmpdir(), "print-preview-"));
const key = join(dir, "key.pem"),
  cert = join(dir, "cert.pem");
try {
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-days",
    "7",
    "-subj",
    "/CN=3D Print Preview",
    "-addext",
    "subjectAltName=IP:" + host,
    "-addext",
    "basicConstraints=critical,CA:FALSE",
    "-addext",
    "extendedKeyUsage=serverAuth",
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  // Serve the built files over HTTP/1.1 without Vite's HTTP/2 negotiation.
  const server = createServer(
    {
      key: readFileSync(key),
      cert: readFileSync(cert),
      ecdhCurve: "X25519:prime256v1",
    },
    (req, res) => {
      const url = req.url.split("?")[0];
      const path = url === "/" ? "/index.html" : url;
      const body = files.get(path);
      if (!body || !["GET", "HEAD"].includes(req.method)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": mime[extname(path)] ?? "application/octet-stream",
        "Content-Length": body.length,
        "Cache-Control": "no-cache",
      });
      res.end(body);
    },
  );
  server.listen(8443, host, () => console.log("https://" + host + ":8443/"));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
