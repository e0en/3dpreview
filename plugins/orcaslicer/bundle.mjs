import { build } from "vite";
import { writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../", import.meta.url));
const result = await build({
  root,
  configFile: false,
  publicDir: false,
  logLevel: "warn",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    write: false,
    lib: {
      entry: "plugins/orcaslicer/preview.tsx",
      name: "Preview",
      formats: ["iife"],
    },
  },
});
const { output } = Array.isArray(result) ? result[0] : result;
const js = output.find((f) => f.type === "chunk").code;
const css = output.find((f) => f.fileName.endsWith(".css")).source;
await mkdir(root + "build", { recursive: true });
await writeFile(
  root + "build/preview.html",
  `<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>FDM Preview</title><style>${css}</style>
<body data-endpoint="__ENDPOINT__" data-exported="__EXPORTED__">
<div id="root"></div><script>${js.replaceAll("</script", "<\\/script")}</script></body>`,
);
