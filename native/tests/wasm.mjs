import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import sharp from "sharp";
import { openBgcode } from "@chestnutlabs/gcode-bgcode";
import { binary, parse } from "./bridge.mjs";
import { packLighting } from "../../src/probe.ts";
import {
  slicer,
  renderCore,
  instantiate,
  requests,
  pngStream,
} from "../../src/bridge.ts";
import {
  defaults,
  infillPatterns,
  layerStep,
  minLayerHeight,
  nozzles,
  sliceRules,
  skinLayers,
} from "../../src/sliceSettings.ts";
import { createHash } from "node:crypto";
import {
  colorMix,
  rgb,
  material,
  names,
  presets,
  restoreMaterial,
} from "../../src/material.ts";

test("saved preset IDs retain their finishes independently of button order", () => {
  const keys = [
    "pla",
    "matte",
    "glossy",
    "silk",
    "galaxy",
    "marble",
    "clear",
    "carbon",
    "mix",
  ];
  assert.equal(names.length, keys.length);
  keys.forEach((key, id) => {
    const p = presets[key];
    assert.equal(p.id, id);
    assert.equal(names[id], p.name);
    const value = material(id);
    assert.deepEqual(restoreMaterial(JSON.stringify(value)), value);
    assert.deepEqual(value, {
      preset: id,
      color: value.color,
      rough: p.roughness,
      clear: p.transmission ?? 0,
      silk: p.silk ?? false,
      particles: p.particles ?? false,
      glitter: p.glitter ?? false,
    });
  });
  for (const { settings } of colorMix)
    assert.equal(settings.rough, settings.glitter ? 38 : 16);
});

const core = instantiate(binary);
const { maxLayerHeight, settingsError } = sliceRules(requests(core));
test("Rust counts layers at near-integral heights and checks vase limits", () => {
  const { send } = requests(core);
  const count = (height, settings = defaults) =>
    send({ op: "Count", volumes: 1, painted: false, height, settings });
  assert.equal(count(1.000001), 5);
  assert.equal(count(1.001), 6);
  assert.throws(
    () => count(0.6, { ...defaults, spiralVase: true }),
    /Spiral vase/,
  );
  for (const infillDensity of [-1, 0.5, 101, NaN])
    assert.match(settingsError({ ...defaults, infillDensity }), /infill/);
});
test("streamed BGCode and independently decoded G-code match the original Benchy segments", async () => {
  const bytes = readFileSync(
    new URL("../../public/benchy-indx-8t.bgcode", import.meta.url),
  );
  const { gcode } = await openBgcode(bytes);
  const a = parse(gcode);
  const b = parse(bytes, undefined, undefined, 0, "8t.bgcode");
  assert.deepEqual(a.layers, b.layers);
  assert.deepEqual(a.tools, b.tools);
  for (const model of [a, b]) {
    assert.ok(model.chunks.length > 1);
    const digest = createHash("sha256");
    const signed = createHash("sha256");
    for (const chunk of model.chunks) {
      signed.update(chunk);
      // Preserve the pre-exterior-flag geometry reference independently.
      const original = chunk.slice();
      for (let i = 12; i < original.length; i += 15)
        original[i] = Math.abs(original[i]);
      digest.update(original);
    }
    assert.equal(
      signed.digest("hex"),
      "4d21fec54fc10a7ef4b1abbf7f80b0efe3d2ac18ef7f8e77f47def5d86985028",
    );
    assert.equal(
      digest.digest("hex"),
      "261c9b6998189c580d8b40f77b7819dfbf69b094cfccd68ab26df03f1514844d",
    );
  }
  bytes[bytes.length - 1] ^= 1;
  assert.throws(
    () => parse(bytes, undefined, undefined, 0, "bad.bgcode"),
    /checksum/,
  );
});

test("ordinary G-code uses the same ring statistics as sliced models", () => {
  const file = new TextEncoder().encode(
    "M83\nG0 Z0.2\nG1 X20 E0.7\nG1 Y20 E0.8\nG1 X0 E0.9\n",
  );
  const model = parse(file);
  assert.deepEqual(model.beadProfile, slicer(binary).beadProfile(model.chunks));
  assert.ok(model.beadProfile.every((n) => Number.isFinite(n) && n > 0));
});

test("a G-code command crossing the read buffer keeps tool, origin and extrusion state", () => {
  const prefix = "M83\nT2\nG0 X10 Z0.2\nG92 X0\n;";
  const suffix = "\nG1X1.25Y-.5E1\nG1X2E1";
  const split = prefix + " ".repeat(256 * 1024 - prefix.length - 6) + suffix;
  const encode = (text) => new TextEncoder().encode(text);
  const model = parse(encode(split));
  assert.deepEqual(model, parse(encode(prefix + suffix)));
  assert.deepEqual(model.tools, [2]);
  assert.equal(model.chunks[0][3 * 15 + 3], 11.25);
});

// Independent reference for the Rust implementation.
// Invert a 1 mm Kubelka–Munk slab once per slot. Use the linear swatch as
// thick-layer reflectance and its relative tint for the transmitted light.
function colorMixMedium(color, clear, reference = 0, scatter = 1) {
  const pigment = rgb(color).map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  const peak = Math.max(...pigment, 1e-6);
  const absorption = [];
  const scattering = [];
  // Match desktop bodyAlbedo at the catalogued transmission. Moving the
  // transparency slider changes optical depth without changing the dye.
  const k = reference > 0 && reference < 100 ? -Math.log(reference / 100) : 0;
  for (const channel of pigment) {
    const dye = Math.max(1e-6, channel / peak);
    const albedo = k ? (channel * k) / (k - Math.log(dye)) : channel;
    // A clipped display channel does not imply zero spectral transmission.
    const t = Math.max(1e-6, (clear / 100) * (k ? dye : Math.max(0.04, dye)));
    // Match desktop materialMedium. Scattering changes the reflected
    // fraction only for light that can travel through the pigment.
    const odds = scatter + t * (1 - albedo) * (1 - scatter);
    const r = Math.min(1, (scatter * albedo) / odds);
    const u = 1 - r * r;
    const b = Math.log(Math.max(1, (u + Math.hypot(u, 2 * r * t)) / (2 * t)));
    absorption.push((b * (1 - r)) / (1 + r));
    scattering.push(u < 0.001 ? 1 / t - 1 : (2 * r * b) / u);
  }
  return { absorption, scattering };
}

test("WASM matches the optical coefficients of the web presets", () => {
  for (const {
    optics: { color, reference, scatter },
    settings: { clear },
  } of colorMix) {
    const { absorption, scattering } = colorMixMedium(
      color,
      clear,
      reference,
      scatter,
    );
    const p = core.medium(
      parseInt(color.slice(1), 16),
      clear,
      reference,
      scatter,
    );
    const result = new Float64Array(core.memory.buffer, p, 8);
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(result[i] - absorption[i]) < 1e-9);
      assert.ok(Math.abs(result[i + 4] - scattering[i]) < 1e-9);
    }
  }
});

function slice({ op, ...data }) {
  const bytes = new TextEncoder().encode(JSON.stringify({ op, data }));
  const p = core.input(bytes.length);
  new Uint8Array(core.memory.buffer, p, bytes.length).set(bytes);
  const len = core.slice();
  const result = JSON.parse(
    new TextDecoder().decode(
      new Uint8Array(core.memory.buffer, core.metadata(), len),
    ),
  );
  assert.ok(!result.error, result.error);
  return result;
}

test("partial Rust settings produce the same interior roads as web defaults", () => {
  const square = [
    [0, 0],
    [20, 0],
    [20, 20],
    [0, 20],
  ];
  const layer = (settings) =>
    slice({
      op: "Layer",
      volume: 0,
      start: true,
      index: skinLayers,
      height: 20,
      settings,
      sections: Array(2 * skinLayers + 1).fill([square]),
    });
  assert.equal(settingsError(defaults), undefined);
  const expected = layer(defaults);
  assert.ok(expected.roads.some((r) => r.role === "Infill"));
  assert.deepEqual(layer({}), expected);
  for (const infillPattern of infillPatterns) {
    assert.deepEqual(
      layer({ infillPattern }),
      layer({ ...defaults, infillPattern }),
    );
  }
  for (const nozzle of nozzles) {
    const max = maxLayerHeight(nozzle);
    for (const layerHeight of [minLayerHeight, max]) {
      const settings = { ...defaults, nozzle, layerHeight };
      assert.equal(settingsError(settings), undefined);
      assert.equal(layer(settings).width, nozzle * 1.125);
    }
    for (const layerHeight of [
      minLayerHeight - layerStep,
      max + layerStep,
      minLayerHeight + layerStep / 2,
    ]) {
      const settings = { ...defaults, nozzle, layerHeight };
      assert.ok(settingsError(settings));
      assert.throws(() => layer(settings), /Invalid layer height/);
    }
  }
});

test("WASM preserves exact vase endpoints across JSON turns", () => {
  const square = [
    [-10, -10],
    [10, -10],
    [10, 10],
    [-10, 10],
  ];
  let previous, top;
  for (let index = 0; index < 100; index++) {
    const layer = slice({
      op: "Layer",
      volume: 0,
      start: index === 0,
      settings: { spiralVase: true },
      index,
      height: 20,
      sections: [[square]],
    });
    const current = layer.roads[0].points;
    if (index < 3) {
      previous = current;
      top = layer.z;
      continue;
    }
    const [loop, turn] = slice({
      op: "Spiral",
      previous,
      current,
      z: layer.z,
      height: layer.height,
    });
    assert.equal(turn.spiralZ[0], top);
    assert.deepEqual(turn.points[0], previous[0]);
    top = turn.spiralZ.at(-1);
    previous = loop;
  }
  assert.equal(top, 20);
});

test("lighting restores wrapping channels across adjacent texels", () => {
  const { unpackLighting } = renderCore(binary);
  const words = Uint16Array.of(65535, 3, 16, 0, 1, 0, 8, 65535);
  assert.deepEqual(new Uint16Array(unpackLighting(packLighting(words))), words);
  assert.throws(() => unpackLighting(new Uint8Array(7)), /Truncated/);
});

test("paint lookup keeps the base at the depth limit and reuses the tree across batches", () => {
  const worker = slicer(binary);
  const positions = Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0);
  worker.surface(0, { positions, tools: Uint8Array.of(7) });
  const at = (z) =>
    worker.send({
      op: "Lookup",
      volume: 0,
      point: [0.25, 0.25, z],
      depth: 0.5,
      base: 3,
    });
  assert.equal(at(0.499), 7);
  assert.equal(at(0.5), 3);
  worker.send({
    op: "Begin",
    min_z: 0,
    tools: [],
    mixing: { stacks: {}, spectrum: {} },
    volumes: [{ tool: 3 }],
    wait_seed: false,
    wait_mix: false,
  });
  assert.equal(at(0), 7);
  assert.throws(
    () => worker.surface(0, { positions, tools: new Uint8Array() }),
    /paint data/,
  );
});

test("still AA exposes centered offsets and linear weights through WASM", () => {
  const { jitter, sampleWeight } = renderCore(binary);
  assert.equal(jitter(0, 0.75, false), 0);
  assert.equal(jitter(1, 0.75, true), -0.25);
  assert.equal(jitter(2, 0.75, false), -0.375);
  assert.equal(jitter(2, 0.5, false), -0.25);
  for (let i = 0; i < 256; i++) assert.equal(sampleWeight(i), 1 / (i + 1));
});

test("PNG export preserves straight RGBA, including hidden colors and odd rows", async () => {
  const data = new Uint8ClampedArray([
    220, 30, 10, 255, 20, 240, 80, 127, 40, 0, 160, 0, 255, 255, 255, 1, 0, 0,
    0, 255, 64, 32, 16, 64,
  ]);
  const stream = pngStream(binary, 3, 2);
  stream.write(1, (row) => row.set(data.subarray(0, 12)));
  assert.throws(() => stream.finish(), /Incomplete PNG/);
  assert.throws(() => stream.write(2, () => {}), /Invalid PNG row count/);
  stream.write(1, (row) => row.set(data.subarray(12)));
  const blob = stream.finish();
  assert.equal(blob.type, "image/png");
  const { data: decoded, info } = await sharp(
    Buffer.from(await blob.arrayBuffer()),
  )
    .raw()
    .toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [3, 2, 4]);
  assert.deepEqual(decoded, Buffer.from(data));
  assert.throws(() => stream.write(1, () => {}), /Invalid PNG row count/);
});

test("4K PNG tiles crop the shared halo at each seam", () => {
  const { pngTiles } = renderCore(binary);
  assert.throws(() => pngTiles(0, 1), /dimensions/);
  const tiles = pngTiles(3840, 2160);
  assert.deepEqual(
    tiles.map(({ x, y, left, top, cols, rows }) => [
      x + left,
      y + top,
      cols,
      rows,
    ]),
    [
      [0, 0, 1920, 1080],
      [1920, 0, 1920, 1080],
      [0, 1080, 1920, 1080],
      [1920, 1080, 1920, 1080],
    ],
  );
  assert.ok(tiles.every(({ w, h }) => w > 1920 && h > 1080));
});

test("floor reflections respect the long-edge limit at odd widths", () => {
  const { reflectionSize } = renderCore(binary);
  assert.deepEqual(reflectionSize(1923, 1080, true), [480, 270]);
  assert.deepEqual(reflectionSize(1923, 1080, false), [240, 135]);
});
