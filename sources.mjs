import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  copyFileSync,
  renameSync,
  existsSync,
  readdirSync,
} from "node:fs";

// Run after offline.mjs so the service worker never precaches source archives.
const cache = "build/source-cache";
mkdirSync(cache, { recursive: true });
mkdirSync("dist/source", { recursive: true });
const compactHash =
  "3d36c04378d88c165408495cae26637ead1c0e65736fcccce70a7331d123446c";

// Keep the full source and build system. Omit upstream fixtures, samples and docs.
function compactOCCT(input, output, revision) {
  const dir = mkdtempSync(cache + "/pack-");
  const root = "OCCT-" + revision;
  try {
    execFileSync("tar", [
      "-xzf",
      input,
      "-C",
      dir,
      ...["data", "samples", "tests", "dox"].map(
        (folder) => "--exclude=" + root + "/" + folder,
      ),
    ]);
    execFileSync("tar", [
      "--sort=name",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "--mtime=@0",
      "-czf",
      output,
      "-C",
      dir,
      root,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function source(name, repo, revision, expected) {
  const path = cache + "/" + name + ".tar.gz";
  if (!existsSync(path))
    execFileSync(
      "curl",
      [
        "-fsSL",
        "--retry",
        "2",
        "-o",
        path + ".part",
        "https://codeload.github.com/" + repo + "/tar.gz/" + revision,
      ],
      { stdio: "inherit" },
    );
  const file = existsSync(path) ? path : path + ".part";
  const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
  const compact = name === "occt" && hash === compactHash;
  if (!compact && hash !== expected)
    throw Error("Source checksum mismatch: " + file);
  if (file !== path) renameSync(file, path);
  const output = "dist/source/" + name + ".tar.gz";
  if (name === "occt" && !compact) compactOCCT(path, output, revision);
  else copyFileSync(path, output);
}

source(
  "importer",
  "kovacsv/occt-import-js",
  "c2148e54b456b571238d35cac037d304053d64b2",
  "2bd3799b2ac56cbf3f0df6300a51c8890e137bd001462702b356f621e33ff192",
);
source(
  "occt",
  "Open-Cascade-SAS/OCCT",
  "d2abb6d844231cb8f29be6894440874a4700e4a5",
  "2715d89a1bc44dfd34dab88f729c445ea93f6b57d6539b0c89614a80ae144a6c",
);

copyFileSync("source.html", "dist/source/index.html");
execFileSync("tar", [
  "-czf",
  "dist/source/web.tar.gz",
  "LICENSE",
  "wrangler.jsonc",
  "public/_headers",
  "public/preload-demo.js",
  "README.md",
  "docs/preview.png",
  "index.html",
  "public/share.jpg",
  "source.html",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "vite.config.ts",
  "licenses.mjs",
  "offline.mjs",
  "studio.mjs",
  "sources.mjs",
  "slice.test.mjs",
  "test/cube.stl",
  "lan.mjs",
  "assets/flecks.svg",
  "assets/watermark.svg",
  "assets/oak-veneer.jpg",
  "assets/OCCT_LGPL_EXCEPTION.txt",
  "src/materials.json",
  "src/presets.json",
  "src/sceneLayout.json",
  "src/slicing.json",
  "native/Cargo.toml",
  "native/build.rs",
  "native/Cargo.lock",
  "native/src",
  "native/tests",
  "native/examples",
  "native/include",
  "native/THIRD_PARTY.txt",
  "native/README.md",
  ...readdirSync("src")
    .filter((name) => /\.(tsx?|wgsl|css)$/.test(name))
    .map((name) => "src/" + name),
  "public/icon.svg",
  "public/icon-192.png",
  "public/icon-512.png",
  "public/icon-maskable.png",
  "public/manifest.webmanifest",
  "public/benchy.3mf",
  "public/benchy.bgcode",
  "public/benchy-indx-8t.bgcode",
  "public/gridfinity-bin.gcode",
]);
