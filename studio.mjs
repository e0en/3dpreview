// Build the five diffuse sectors and seven reflection levels consumed by gpu.ts.
// Angles are degrees. All lamps face the origin.
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import sharp from "sharp";
import { packLighting } from "./src/probe.ts";

const pi = Math.PI;
function direction(azimuth, elevation) {
  const a = (azimuth * pi) / 180,
    e = (elevation * pi) / 180;
  return [Math.cos(a) * Math.cos(e), Math.sin(a) * Math.cos(e), Math.sin(e)];
}
function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function light(az, el, w, h, rgb, round = false) {
  const axis = direction(az, el),
    right = direction(az + 90, 0),
    up = direction(az, el + 90);
  return (ray) => {
    const depth = dot(axis, ray);
    if (depth <= 0) return;
    const x = dot(right, ray) / (w * depth),
      y = dot(up, ray) / (h * depth);
    if (round ? x * x + y * y < 1 : Math.max(Math.abs(x), Math.abs(y)) < 1)
      return rgb;
  };
}
const presets = [
  {
    name: "Studio",
    softness: 1,
    lights: [
      light(-151, 50, 0.575, 0.34, [8.4, 8, 7.4]),
      light(-44, 28, 0.049, 0.049, [149, 166, 191], true),
      light(91, 22, 0.14, 0.022, [33, 50, 45]),
      light(68, 5, 0.13, 0.13, [41, 48, 55], true),
      light(-124, 3, 0.11, 0.11, [46, 53, 62], true),
    ],
  },
  {
    name: "Softbox",
    softness: 1.55,
    lights: [
      light(-115, 52, 0.98, 0.8, [3.3, 3.32, 3.4]),
      light(38, 35, 0.75, 0.58, [1.84, 1.88, 1.98]),
      light(153, 18, 0.48, 0.35, [1.42, 1.46, 1.55]),
    ],
  },
  {
    name: "Side light",
    softness: 0.4,
    lights: [
      light(-15, 18, 0.18, 0.32, [24.69, 24.69, 24.69]),
      light(161, 32, 0.33, 0.47, [3.11, 3.11, 3.11]),
      light(-104, 64, 0.6, 0.46, [1.15, 1.15, 1.15]),
    ],
  },
];
// Split the upper hemisphere by incident energy. A narrow bright emitter
// retains its angular extent instead of inheriting an entire diffuse sector.
function floorSamples(sectors) {
  const pixels = sectors.flat().map(({ ray, rgb, area }) => ({
    ray,
    flux: rgb.map((c) => c * area * ray[2]),
  }));
  const sum = (items, value) => items.reduce((a, p) => a + value(p), 0);
  const axes = [0, 1, 2];
  const total = axes.map((i) => sum(pixels, (p) => p.flux[i]));
  const rays = [];
  function split(items, count) {
    const energy = sum(items, (p) => p.flux[1]);
    const center = axes.map(
      (i) => sum(items, (p) => p.ray[i] * p.flux[1]) / energy,
    );
    if (count === 1 || items.length === 1) {
      const weight = axes.map((i) => sum(items, (p) => p.flux[i]) / total[i]);
      const length = Math.hypot(...center);
      for (let j = 0; j < count; j++)
        rays.push(
          ...center.map((x) => x / length),
          0,
          ...weight.map((x) => x / count),
          0,
        );
      return;
    }
    const spread = axes.map((i) =>
      sum(items, (p) => p.flux[1] * (p.ray[i] - center[i]) ** 2),
    );
    const axis = spread.indexOf(Math.max(...spread));
    items.sort((a, b) => a.ray[axis] - b.ray[axis]);
    const left = Math.floor(count / 2);
    let cut = 0,
      accumulated = 0;
    while (cut < items.length - 1 && accumulated < (energy * left) / count)
      accumulated += items[cut++].flux[1];
    split(items.slice(0, cut), left);
    split(items.slice(cut), count - left);
  }
  split(pixels, 96);
  return rays.map((x) => Number(x.toFixed(7)));
}

function bake(lights) {
  function studio(ray) {
    for (const lamp of lights) {
      const rgb = lamp(ray);
      if (rgb) return rgb;
    }
    return ambient(ray);
  }
  function ambient(ray) {
    const floor = Math.max(0, -ray[2]) ** 3;
    return [0.008 + 0.12 * floor, 0.01 + 0.15 * floor, 0.012 + 0.16 * floor];
  }
  function eachPixel(width, sample) {
    for (let y = 0; y < width / 2; y++) {
      const elevation = 90 - (360 * (y + 0.5)) / width;
      for (let x = 0; x < width; x++) {
        const azimuth = (360 * (x + 0.5)) / width - 180;
        sample(
          direction(azimuth, elevation),
          azimuth,
          elevation,
          4 * (y * width + x),
        );
      }
    }
  }
  function panorama(width, sample) {
    const data = new Float16Array(width * width * 2);
    eachPixel(width, (ray, az, el, offset) => {
      const rgb = sample(ray);
      data.set(rgb, offset);
      if (rgb.length === 3) data[offset + 3] = 1;
    });
    return data;
  }
  // Integrate the upper hemisphere in solid angle, grouping light for occlusion.
  const sectors = Array.from({ length: 5 }, () => []);
  const emitters = [];
  const resolution = 256;
  eachPixel(resolution, (ray, az, el) => {
    const rgb = studio(ray);
    const area =
      (Math.cos((el * pi) / 180) * 4 * pi) / (resolution * resolution);
    if (el > 0) {
      const sector =
        el > 42 ? 2 : [0, 1, 3, 4][(Math.floor((az + 45) / 90) + 4) % 4];
      sectors[sector].push({ ray, rgb, area });
    }
    if (rgb[0] > 1) emitters.push({ ray, rgb, area });
  });
  const directions = [],
    floorRGB = [0, 0, 0];
  const buffers = sectors.map((sector) => {
    const center = [0, 0, 0];
    for (const { ray, rgb, area } of sector) {
      for (let i = 0; i < 3; i++) center[i] += ray[i] * rgb[1] * area;
    }
    directions.push(...center.map((v) => v / Math.hypot(...center)));
    const map = panorama(64, (n) => {
      const sum = [0, 0, 0, 0];
      for (const { ray, rgb, area } of sector) {
        const w = area * Math.max(0, dot(n, ray));
        for (let j = 0; j < 3; j++) sum[j] += w * rgb[j];
        sum[3] += w;
      }
      return sum;
    });
    for (let i = 0; i < 64; i++)
      for (let c = 0; c < 3; c++) floorRGB[c] += map[4 * i + c] / 64;
    return map;
  });
  buffers.push(panorama(512, studio));
  // GGX half-vector distribution integrated over each emitter. The normalization
  // is the same integral for a uniform hemisphere.
  for (let level = 1; level <= 6; level++) {
    const a2 = (level / 6) ** 4;
    function kernel(cosine) {
      const d = 1 + (a2 - 1) * 0.5 * (1 + cosine);
      return cosine / (d * d);
    }
    let norm = 0;
    for (let j = 0; j < 4096; j++)
      norm += (kernel((j + 0.5) / 4096) * 2) / 4096;
    buffers.push(
      panorama(512 >> level, (n) => {
        const rgb = ambient(n);
        for (const item of emitters) {
          const cosine = dot(item.ray, n);
          if (cosine <= 0) continue;
          const w = (item.area * kernel(cosine)) / norm;
          for (let j = 0; j < 3; j++) rgb[j] += item.rgb[j] * w;
        }
        return rgb;
      }),
    );
  }
  return { directions, floorRGB, buffers, floorRays: floorSamples(sectors) };
}
const probes = [];
const metadata = presets.map(({ name, softness, lights }) => {
  const { directions, floorRGB, buffers, floorRays } = bake(lights);
  probes.push(...buffers.map((a) => Buffer.from(a.buffer)));
  return { name, softness, directions, floorRGB, floorRays };
});
const raw = Buffer.concat(probes);
const packed = packLighting(
  new Uint16Array(raw.buffer, raw.byteOffset, raw.length / 2),
);
if (process.argv.includes("--verify")) {
  const { renderCore } = await import("./src/bridge.ts");
  const module = new WebAssembly.Module(
    readFileSync(
      "native/target/wasm32-unknown-unknown/release/fdm_preview.wasm",
    ),
  );
  if (!raw.equals(Buffer.from(renderCore(module).unpackLighting(packed))))
    throw Error("Studio lighting failed to round-trip");
}
writeFileSync("src/studio.bin", gzipSync(packed, { level: 9 }));
writeFileSync("src/studio.json", JSON.stringify(metadata));

await sharp("assets/oak-veneer.jpg")
  .resize(1024, 1024)
  .webp({ quality: 95 })
  .toFile("src/oak-veneer.webp");

// Native wgpu has no browser image decoder. Build the same sRGB mip chain
// from the web asset without adding a runtime image library.
const oakLevels = [];
let pixels = await sharp("src/oak-veneer.webp").ensureAlpha().raw().toBuffer();
for (let width = 1024; width >= 1; width /= 2) {
  oakLevels.push(pixels);
  if (width > 1)
    pixels = await sharp(pixels, { raw: { width, height: width, channels: 4 } })
      .resize(width / 2, width / 2)
      .raw()
      .toBuffer();
}
writeFileSync("src/oak.bin", gzipSync(Buffer.concat(oakLevels)));
