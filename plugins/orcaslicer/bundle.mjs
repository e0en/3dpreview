import { motionShaders } from "./shaders.mjs";
import { execFileSync } from "node:child_process";
import { build } from "vite";
import sharp from "sharp";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../", import.meta.url));
// The embedded UI needs the same fit calculation as the site, without the slicer.
await mkdir(root + "build", { recursive: true });
execFileSync(
  "rustc",
  [
    "--edition=2024",
    "--target",
    "wasm32-unknown-unknown",
    "--crate-type",
    "cdylib",
    "-C",
    "opt-level=z",
    "-C",
    "strip=symbols",
    "-C",
    "panic=abort",
    "plugins/orcaslicer/camera.rs",
    "-o",
    "build/camera.wasm",
  ],
  { cwd: root },
);
const camera = await readFile(root + "build/camera.wasm");
const result = await build({
  root,
  configFile: false,
  publicDir: false,
  logLevel: "warn",
  define: {
    __CAMERA_WASM__: JSON.stringify([...camera]),
    __MOTION_SHADERS__: JSON.stringify(motionShaders(root)),
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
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
await writeFile(
  root + "build/preview.html",
  `<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>3DPreview</title><style>${css}</style>
<body data-locale="__LOCALE__" data-endpoint="__ENDPOINT__" data-exported="__EXPORTED__">
<div id="root"></div><script>${js.replaceAll("</script", "<\\/script")}</script></body>`,
);

// Use the original artwork as an opacity mask. White knockouts around the
// lens must show the tab background even where they overlap the layers.
const logo = await readFile(root + "public/icon.svg", "utf8");
const size = 80;
const mask = await sharp(Buffer.from(logo.replace(/#[0-9a-f]{6}/gi, "black")))
  .resize(size, size)
  .flatten({ background: "white" })
  .greyscale()
  .negate()
  .raw()
  .toBuffer();
await sharp({
  create: { width: size, height: size, channels: 3, background: "white" },
})
  .joinChannel(mask, { raw: { width: size, height: size, channels: 1 } })
  .png()
  .toFile(root + "build/tab.png");
