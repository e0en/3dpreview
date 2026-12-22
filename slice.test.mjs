import {
  benchmarkScene,
  grade,
  measure,
  hardwareGrade,
} from "./src/benchmark.ts";
import { demos } from "./src/demo.ts";
import { checkpoints } from "./src/convergence.ts";
import { previewFrames } from "./src/previewFrames.ts";
import {
  parse,
  binary,
  projectPalette,
  surfacePaint,
  colorMixMedium,
} from "./native/tests/bridge.mjs";
import { unpackPixels } from "./src/png.ts";
import { defaults } from "./src/sliceSettings.ts";
const spectrumSettings = "Metadata/Prusa_Slicer_full_spectrum.json";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { test } from "node:test";
import { zipSync, strToU8 } from "fflate";
import { chromium, devices } from "playwright-core";
import init from "manifold-3d";
import {
  colorMix,
  detectColorMix,
  importedMaterial,
  material,
  restoreMaterial,
  shaderFeatures,
  lightGain,
  neutralLight,
  useDarkWatermark,
} from "./src/material.ts";
import {
  autoPngSamples,
  previewMode,
  sampleLimit,
  MotionQuality,
  MotionQueue,
  previewSize,
  refinementDelay,
  wallPrepassHeight,
} from "./src/quality.ts";
import { memoryWarning } from "./src/memory.ts";
import { densityLayout } from "./src/pathLayout.ts";
import { checkFileSize, layerHeights, stride } from "./src/path.ts";
import { preview } from "vite";
import {
  fps,
  framePose,
  videoSize,
  standardSizes,
  aspectLabel,
} from "./src/turntable.ts";

test("timelapse follows variable extrusion heights across chunk boundaries", () => {
  const chunks = [
    [0.2, 0.4, 0.4],
    [0.55, 0.85],
  ].map((values) => {
    const paths = new Float32Array(values.length * stride);
    values.forEach((z, i) => (paths[i * stride + 5] = z));
    return paths;
  });
  assert.deepEqual(
    layerHeights({ chunks, layers: [1, 3, 4, 5], low: [0, 0, 0] }),
    new Float32Array([0.2, 0.4, 0.55, 0.85]),
  );
});

test("solid fill keeps full width between turns and separates travel moves", () => {
  const model = parse(
    strToU8(`M83
G0 Z0.2
;TYPE:Top solid infill
;WIDTH:0.42
G1 X20 E1
G1 Y0.38 E0.1
G1 X0 E1
G0 Y0.76
G1 X20 E1`),
  );
  const path = model.chunks[0];
  assert.equal(model.layers.length, 1);
  const runs = [];
  for (let i = 0; i < path.length; i += stride) {
    if (Math.abs(path[i + 3] - path[i]) < 18) continue;
    runs.push(path[i + 12]);
    for (const end of [9, 10]) {
      const projected = Math.abs(Math.cos(path[i + end])) * path[i + 6];
      assert.ok(projected > 0.38);
    }
  }
  assert.equal(runs.length, 3);
  assert.equal(runs[0], runs[1]);
  assert.notEqual(runs[1], runs[2]);
  assert.ok(path[0] < 0 && path[6] < 0.42);
  assert.ok(path.at(-stride + 3) > 20 && path.at(-2) < 0.42);
});

test("ColorMix BGCode matches physical tools even when extrusion starts out of order", () => {
  for (const [order, colors] of [
    ["CMYW", ["#00ffff", "#ff0080", "#ffff00", "#ffffff"]],
    ["CMYK", ["#00FFFF", "#FF00FF", "#FFFF00", "#000000"]],
    ["CMYKW", ["#00FFFF", "#FF0080", "#FFFF00", "#808080", "#FFFFFF"]],
    [
      "CMYWKGS",
      [
        "#00FFFF",
        "#FF00FF",
        "#FFFF00",
        "#FFFFFF",
        "#000000",
        "#FFFF80",
        "#C0C0C0",
      ],
    ],
  ]) {
    const tools = colors.map((_, t) => t).reverse();
    const slots = detectColorMix(tools, colors, "unnamed.bgcode", {});
    assert.equal(
      tools
        .map((t) => slots[t])
        .reverse()
        .join(""),
      order,
    );
    for (const [i, t] of tools.entries()) {
      assert.deepEqual(
        importedMaterial({ tools, colors, colorMix: slots }, i),
        {
          ...colorMix.find((p) => p.code === order[t]).settings,
          color: colors[t],
        },
      );
    }
  }
  const colors = ["#FFFFFF", "#000000"];
  assert.equal(detectColorMix([1, 0], colors, "regular.bgcode", {}), undefined);
  assert.deepEqual(
    detectColorMix([1, 0], colors, "colormix_shady_fish.bgcode", {}),
    { 0: "W", 1: "K" },
  );
  assert.deepEqual(
    detectColorMix([2, 0], ["#014578", , "#FFFFFF"], "model.bgcode", {
      filament_settings_id: "Prusament PLA ColorMix Cyan;;PLA",
    }),
    { 0: "C", 2: "W" },
  );
  assert.deepEqual(detectColorMix([3, 1, 0, 2], [], "cube-CMYK.bgcode", {}), {
    0: "C",
    1: "M",
    2: "Y",
    3: "K",
  });
});

test("Bambu stacks retain physical tools, thickness and one print layer", () => {
  const palette = projectPalette({
    "Metadata/project_settings.config": strToU8(
      JSON.stringify({
        enable_mixed_color_sublayer: "1",
        filament_colour: ["#ffffff", "#0090da", "#ff0000"],
        filament_is_mixed: ["0", "0", "1"],
        filament_mixed_components: ["", "", "2,1"],
        filament_mixed_sublayer_ratios: ["", "", "0.75,0.25"],
      }),
    ),
  });
  const m = parse(
    [
      {
        points: [
          [0, 0],
          [10, 0],
        ],
        height: 0.1,
        z: 0.1,
        width: 0.42,
        tool: 2,
        closed: false,
      },
    ],
    palette,
  );
  assert.deepEqual(m.tools, [0, 1]);
  assert.deepEqual(
    m.tools.map((_, i) => importedMaterial(m, i).color),
    ["#ffffff", "#0090da"],
  );
  // Match the desktop sampling phase, starting at the first dome ring.
  const firstRing = Math.cos((7 * Math.PI) / 16);
  assert.ok(Math.abs(m.beadProfile[0] - 0.42 * firstRing) < 1e-6);
  assert.ok(Math.abs(m.beadProfile[1] - 0.075 * firstRing) < 1e-6);
  assert.deepEqual(m.layers, [14]);
  assert.deepEqual(m.colorMix, {});
  const c = m.chunks[0];
  for (const [i, z, h, slot] of [
    [3, 0.075, 0.075, 1],
    [10, 0.1, 0.025, 0],
  ]) {
    assert.equal(c[i * stride + 2], Math.fround(z));
    assert.equal(c[i * stride + 7], Math.fround(h));
    assert.equal(c[i * stride + 8], 3 * 512 + slot);
  }
});
test("open roads keep the same end rings across travel and tool changes", () => {
  const build = (change) =>
    parse(strToU8("M83\nG0 Z0.2\nG1 X10 E1\n" + change + "\nG1 X20 E1"))
      .chunks[0];
  const travel = build("G0 X11\nG0 X10"),
    swap = build("T1");
  assert.equal(swap.length, 14 * stride);
  for (let i = 0; i < swap.length; i++)
    if (i % stride !== 8) assert.equal(swap[i], travel[i]);
  assert.equal(swap[4 * stride + 3], 10);
  assert.equal(swap[5 * stride + 13], Math.fround(0.45 * Math.SQRT1_2));
  assert.equal(
    swap[6 * stride + 13],
    Math.fround(0.45 * Math.cos((7 * Math.PI) / 16)),
  );
  assert.equal(swap[4 * stride], Math.fround(10 - 0.45 / 2));
});

test("paint lookup includes faces beyond four million decoded triangles", () => {
  let code = "8";
  for (let depth = 0; depth < 6; depth++) code = code.repeat(4) + "3";
  const surface = {
    vertices: [],
    faces: [],
    paint: [],
  };
  for (let i = 0; i < 1024; i++) {
    const x = i % 32;
    const y = Math.floor(i / 32);
    surface.vertices.push(x, y, 0, x + 1, y, 0, x, y + 1, 0);
    surface.faces.push(3 * i, 3 * i + 1, 3 * i + 2);
    surface.paint.push(code);
  }
  const paint = surfacePaint(surface);
  assert.equal(paint(31.1, 31.2, 0, 0.1), 1);
  assert.equal(paint(31.1, 31.2, 1, 0.1), 0);
});

test("Full Spectrum resolves physical swatches independently of extrusion order", () => {
  const colors = [
    "#D9D4C4",
    "#3D3E3C",
    "#3ec0ff",
    "#FF4F4F",
    "#FBEB7D",
    "#FF00FF",
    "#113355",
  ];
  const model = { tools: [1, 0, 3, 4, 2, 5, 6], colors, colorMix: "spectrum" };
  for (const [slot, code] of ["K", "W", null, "Y", "C", "M", null].entries()) {
    const original = colors[model.tools[slot]];
    const expected = code
      ? colorMix.find((p) => p.code === code).settings
      : material(0, original);
    assert.deepEqual(importedMaterial(model, slot), expected);
  }
  assert.equal(colors[1], "#3D3E3C");
  assert.deepEqual(
    importedMaterial({ ...model, colorMix: {} }, 0),
    material(0, "#3D3E3C"),
  );
});

test("Full Spectrum v2 paint maps extended IDs to physical layer ratios", () => {
  const palette = projectPalette({
    [spectrumSettings]: strToU8(
      JSON.stringify({
        physical_extruders: [
          { id: 1, color: "#123456" },
          { id: 2, color: "#ABCDEF" },
        ],
        virtual_extruders: [
          {
            id: 26,
            components: [
              { extruder: 1, ratio: 0.25 },
              { extruder: 2, ratio: 0.75 },
            ],
          },
        ],
      }),
    ),
  });
  const surface = {
    vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0],
    faces: [0, 1, 2],
    paint: ["09EC"],
    paintEncoding: "prusa-v2",
  };
  const paint = surfacePaint(surface);
  const tool = paint(0.2, 0.2, 0, 1);
  assert.equal(tool, 25);
  assert.throws(
    () => surfacePaint({ ...surface, paint: ["0EC"] }),
    /paint data/,
  );
  assert.equal(
    surfacePaint({ ...surface, paint: ["EC"], paintEncoding: undefined })(
      0.2,
      0.2,
      0,
      1,
    ),
    16,
  );
  const paths = Array.from({ length: 8 }, (_, i) => ({
    points: [
      [0, 0],
      [10, 0],
    ],
    z: 0.2 * (i + 1),
    height: 0.2,
    width: 0.45,
    closed: false,
    tool,
  }));
  const m = parse(
    paths.flatMap((p) => [p, p]),
    palette,
  );
  assert.deepEqual(m.colors, ["#123456", "#ABCDEF"]);
  const tools = m.layers.map(
    (end) => m.tools[m.chunks[0][(end - 1) * stride + 8] % 32],
  );
  assert.deepEqual(tools, [1, 0, 1, 1, 1, 0, 1, 1]);
  assert.throws(
    () =>
      projectPalette({
        [spectrumSettings]: strToU8(
          JSON.stringify({
            physical_extruders: [],
            virtual_extruders: [
              { id: 5, components: [{ extruder: 9, ratio: 1 }] },
            ],
          }),
        ),
      }),
    /virtual filament/,
  );
});

test("only transmitting single materials specialize the patterned floor bounce", () => {
  const clear = { ...material(), clear: 90 };
  const pattern = (floor, slots = [clear], blend = false) =>
    shaderFeatures(slots, blend, floor).floorPattern;
  assert.equal(pattern("mat"), 2);
  assert.equal(pattern("oak"), 3);
  assert.equal(pattern("stone"), 5);
  for (const floor of ["flat", "paper", "glass"])
    assert.equal(pattern(floor), 0);
  assert.equal(pattern("oak", [{ ...clear, clear: 0 }]), 0);
  assert.equal(pattern("oak", [clear, clear]), 0);
  assert.equal(pattern("oak", [clear], true), 0);
  assert.equal(pattern("oak", [{ ...clear, particles: true }]), 3);
});

test("ColorMix survives saved materials and includes opaque black", () => {
  const black = colorMix.find((p) => p.name === "Black").settings;
  assert.equal(black.clear, 0);
  const plain = material(0, black.color);
  assert.equal(shaderFeatures([plain, material(6)], false).useColorMix, 0);
  assert.equal(shaderFeatures([plain, material()], true).useColorMix, 1);
  assert.equal(shaderFeatures([plain, black], false).useColorMix, 0);
  for (const { settings } of colorMix) {
    const restored = restoreMaterial(JSON.stringify(settings));
    assert.deepEqual(restored, settings);
    assert.equal(shaderFeatures([plain, restored], true).useColorMix, 1);
  }
});

import { renderCore, slicer } from "./src/bridge.ts";
import { writeMaterials } from "./src/sceneUniforms.ts";
import layouts from "./src/sceneLayout.json" with { type: "json" };
const rendererCore = renderCore(binary);
const { cameraFrame, fitZoom, nextShadowRows, refinementBatches } =
  rendererCore;
function packed(model, slot, material) {
  const s = layouts.Scene;
  const u = new Float32Array(s.floats);
  const materials = model.tools.map((_, i) =>
    i === slot ? material : importedMaterial(model, i),
  );
  writeMaterials(u, model, { materials, blend: true }, rendererCore);
  const start = s.materials + slot * s.materialsStride;
  const medium = s.media + slot * s.mediaStride;
  return {
    color: Array.from(u.slice(start, start + 3), (v) => Math.round(v * 255)),
    absorption: u.slice(medium, medium + 3),
    scattering: u.slice(medium + 4, medium + 7),
  };
}
test("ColorMix calibrates display aliases without replacing edited or ordinary colors", () => {
  const model = {
    tools: [1, 0],
    colors: ["#00ffff", "#FF0080"],
    colorMix: { 0: "C", 1: "M" },
  };
  const cyan = importedMaterial(model, 1);
  assert.deepEqual(packed(model, 1, cyan).color, [0, 187, 214]);
  assert.equal(cyan.color, "#00ffff");
  assert.deepEqual(
    packed(model, 0, importedMaterial(model, 0)).color,
    [220, 0, 174],
  );
  assert.deepEqual(
    packed(model, 1, { ...cyan, color: "#014578" }).color,
    [1, 69, 120],
  );
  assert.deepEqual(
    packed(model, 1, material(0, cyan.color)).color,
    [0, 255, 255],
  );
  assert.deepEqual(
    packed({ ...model, colors: [] }, 1, cyan).color,
    [0, 255, 255],
  );
});

test("ColorMix cyan absorbs red and keeps its dye ratio when transparency changes", () => {
  const { color, clear } = colorMix.find((p) => p.code === "C").settings;
  for (const transparency of [20, clear, 80]) {
    const { absorption: k, scattering: s } = colorMixMedium(
      color,
      transparency,
      clear,
    );
    const bulk = k.map(
      (a, i) => s[i] / (a + s[i] + Math.sqrt(a * (a + 2 * s[i]))),
    );
    assert.equal(bulk[0], 0);
    assert.ok(k[0] > 13);
    assert.ok(bulk[1] < 0.4 && bulk[1] > 0.3);
    assert.ok(Math.abs(bulk[2] - 0.67244) < 0.00001);
  }
});

test("ColorMix uses desktop dye reference and scattering for recognized swatches", () => {
  const model = {
    tools: [0, 1, 2],
    colors: ["#00FFFF", "#FF0080", "#FFFF00"],
    colorMix: { 0: "C", 1: "M", 2: "Y" },
  };
  // desktop/lighting.glsl materialMedium at the catalogued transmission.
  for (const [slot, channel, k, s] of [
    [0, 1, 0.374534, 0.893553],
    [1, 0, 0.032203, 1.138067],
    [2, 1, 0.089355, 3.635055],
  ]) {
    const material = importedMaterial(model, slot);
    const medium = packed(model, slot, material);
    assert.ok(Math.abs(medium.absorption[channel] - k) < 1e-6);
    assert.ok(Math.abs(medium.scattering[channel] - s) < 1e-6);
  }
});

test("ColorMix coefficients remain finite for opaque and transparent swatches", () => {
  for (const color of ["#000000", "#FFFFFF", "#00BBD6", "#232323"]) {
    for (const clear of [0, 50, 100]) {
      const { absorption, scattering } = colorMixMedium(color, clear);
      for (const value of [...absorption, ...scattering])
        assert.ok(Number.isFinite(value) && value >= 0);
    }
  }
  const white = colorMixMedium("#FFFFFF", 50);
  assert.ok(white.absorption.every((k) => k === 0));
  assert.deepEqual([...white.scattering], [1, 1, 1]);
});

test("ColorMix coefficients reproduce the swatch and 1 mm transmission", () => {
  const { absorption, scattering } = colorMixMedium("#808080", 40);
  const k = absorption[0],
    s = scattering[0];
  const b = Math.sqrt(k * (k + 2 * s));
  const reflectance = s / (k + s + b);
  const transmission = b / (b * Math.cosh(b) + (k + s) * Math.sinh(b));
  assert.ok(Math.abs(reflectance - 0.2158605) < 1e-6);
  assert.ok(Math.abs(transmission - 0.4) < 1e-6);
});

test("studio shadow rays integrate an unblocked floor to white", () => {
  const probes = JSON.parse(readFileSync("src/studio.json", "utf8"));
  for (const { name, floorRays } of probes) {
    const total = [0, 0, 0];
    assert.equal(
      floorRays.length,
      layouts.Scene.floorRaysCount * layouts.Scene.floorRaysStride,
    );
    for (let i = 0; i < floorRays.length; i += 8) {
      const [x, y, z] = floorRays.slice(i, i + 3);
      assert.ok(z > 0 && Math.abs(Math.hypot(x, y, z) - 1) < 1e-6, name);
      for (let c = 0; c < 3; c++) {
        const weight = floorRays[i + 4 + c];
        assert.ok(weight > 0, name);
        total[c] += weight;
      }
    }
    assert.ok(
      total.every((v) => Math.abs(v - 1) < 1e-5),
      name,
    );
  }
});

test("lighting gains preserve neutral colors and scale linear light", () => {
  assert.deepEqual(lightGain(neutralLight), [1, 1, 1]);
  for (const temperature of [2500, 4200, 6500, 8300, 10500]) {
    const gain = (intensity) => lightGain({ temperature, intensity });
    const [red, green, blue] = gain(100);
    assert.deepEqual(gain(0), [0, 0, 0]);
    assert.deepEqual(gain(200), [red * 2, green * 2, blue * 2]);
    assert.equal(Math.sign(red - blue), Math.sign(6500 - temperature));
  }
});

test("each turntable frame advances one step across the loop boundary", () => {
  for (const seconds of [4, 8, 12, 20]) {
    const count = fps * seconds;
    const angles = Array.from(
      { length: count },
      (_, i) =>
        framePose(
          { turntable: true, timelapse: false, az: -60, layer: 50 },
          i,
          count,
        ).az,
    );
    assert.equal(angles[0], -60);
    for (let i = 0; i < count; i++) {
      const step = (angles[(i + 1) % count] - angles[i] + 360) % 360;
      assert.ok(Math.abs(step - 360 / count) < 1e-8);
    }
  }
});

test("timelapse builds to the selected layer independently of rotation", () => {
  for (const turntable of [false, true]) {
    for (const layer of [2, 45, 605]) {
      const motion = { turntable, timelapse: true, az: 15, layer };
      const frames = Array.from({ length: 120 }, (_, i) =>
        framePose(motion, i, 120),
      );
      assert.deepEqual(frames[0], { az: 15, layer: 1 });
      assert.equal(frames.at(-1).layer, layer);
      for (const [i, frame] of frames.entries()) {
        assert.equal(frame.az, turntable ? (15 + 3 * i) % 360 : 15);
        if (i) assert.ok(frame.layer >= frames[i - 1].layer);
        assert.equal(
          framePose({ ...motion, timelapse: false }, i, 120).layer,
          layer,
        );
      }
    }
  }
});

test("camera input interrupts refinement until the last pointer lifts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 16);
  globalThis.cancelAnimationFrame = clearTimeout;
  t.after(() => {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  const draws = [];
  const gpu = { stopRefinement: t.mock.fn() };
  const frames = previewFrames(
    () => gpu,
    (moving) => draws.push(moving),
  );
  const tick = (ms) => t.mock.timers.tick(ms);
  frames.down(1);
  assert.equal(gpu.stopRefinement.mock.callCount(), 1);
  frames.render(true);
  assert.deepEqual(draws, [true]);
  draws.length = 0;
  frames.down(2);
  frames.render(true);
  frames.render(true);
  assert.deepEqual(draws, []);
  tick(16);
  frames.end(2);
  tick(500);
  tick(16);
  assert.deepEqual(draws, [true]);
  frames.end(1);
  tick(160);

  // Move again between the idle timeout and its animation frame.
  const work = Promise.withResolvers();
  gpu.pending = work.promise;
  frames.render(true);
  tick(16);
  frames.render(true);
  tick(500);
  tick(16);
  assert.deepEqual(draws, [true]);
  gpu.pending = undefined;
  work.resolve();
  await work.promise;
  assert.deepEqual(draws, [true, true]);
  tick(160);
  tick(16);
  assert.deepEqual(draws, [true, true, false]);
});

test("adaptive shading shrinks slow ranges and advances through a full sample", () => {
  const budget = rendererCore.shadingBudget();
  assert.equal(budget.end(0), 8);
  budget.begin(0, 8, 0);
  budget.finish(128);
  assert.equal(budget.end(0), 2);
  assert.equal(budget.end(8), 10);
  budget.begin(8, 10, 128);
  budget.finish(130);
  assert.equal(budget.end(10), 26);
  budget.begin(26, 27, 130);
  budget.finish(1400);
  assert.equal(budget.end(26), 27);
  assert.equal(budget.end(63), 64);
  budget.beginMsaa();
  assert.equal(budget.end(0), 1);
});

test("shadow batches use measured throughput without dropping the last row", () => {
  assert.equal(nextShadowRows(8, 0, 72), 72);
  assert.equal(nextShadowRows(8, 20, 72), 15);
  assert.equal(nextShadowRows(15, 60, 57), 10);
  assert.equal(nextShadowRows(10, 1500, 47), 1);
  assert.equal(nextShadowRows(10, 10, 1), 1);
});

test("slow frames increase the number of path batches without a time cutoff", () => {
  assert.equal(refinementBatches(16), 0);
  assert.equal(refinementBatches(17), 1);
  assert.equal(refinementBatches(100), 1);
  assert.equal(refinementBatches(101), 2);
  assert.equal(refinementBatches(350), 4);
  assert.equal(refinementBatches(1500), 8);
});

test("only fast views that need more than 16 samples pause for input", () => {
  assert.equal(refinementDelay(8, 100), 0);
  assert.equal(refinementDelay(16, 100), 250);
  assert.equal(refinementDelay(16, 400), 0);
  assert.equal(refinementDelay(32, 100), 0);
});

test("automatic PNG quality scales with the first two samples and stays within 4–64", () => {
  assert.equal(autoPngSamples(0), 64);
  assert.equal(autoPngSamples(32), 32);
  assert.equal(autoPngSamples(125), 16);
  assert.equal(autoPngSamples(126), 8);
  assert.equal(autoPngSamples(1000), 4);
});

test("video exports preserve the viewport shape with even dimensions", () => {
  assert.deepEqual(videoSize(1600, 900, 1280), { width: 1280, height: 720 });
  assert.deepEqual(videoSize(390, 622, 720), { width: 452, height: 720 });
  assert.deepEqual(videoSize(555, 555, 1920), { width: 1920, height: 1920 });
});

test("export labels show exact standard ratios and compact viewport ratios", () => {
  assert.deepEqual(
    standardSizes.map(({ width, height }) => aspectLabel(width, height)),
    ["16:9", "16:9", "9:16", "9:16", "1:1", "4:5"],
  );
  assert.equal(aspectLabel(585, 933), "≈1:1.59");
  assert.equal(aspectLabel(1280, 822), "≈1.56:1");
});

test("PNG readback skips row padding and converts canvas pixels to straight RGBA", () => {
  const source = new Uint8Array(512);
  source.set([17, 31, 67, 255, 10, 20, 30, 85]);
  source.fill(255, 8, 256);
  source.set([0, 0, 0, 0, 7, 8, 9, 255], 256);
  const pixels = { width: 2, height: 2, data: new Uint8ClampedArray(16) };
  unpackPixels(source, 256, true, pixels);
  assert.deepEqual(
    [...pixels.data],
    [67, 31, 17, 255, 90, 60, 30, 85, 0, 0, 0, 0, 9, 8, 7, 255],
  );
  unpackPixels(source, 256, false, pixels);
  assert.deepEqual(
    [...pixels.data],
    [17, 31, 67, 255, 30, 60, 90, 85, 0, 0, 0, 0, 7, 8, 9, 255],
  );
});

test("PNG coverage ignores padding and counts even faint edges", () => {
  const source = new Uint8Array(512).fill(255);
  source[3] = source[259] = 0;
  const pixels = { width: 1, height: 2, data: new Uint8ClampedArray(8) };
  assert.equal(unpackPixels(source, 256, false, pixels), false);
  source[259] = 1;
  assert.equal(unpackPixels(source, 256, false, pixels), true);
});

test("PNG bands place a cropped tile at the right column on every row", () => {
  const source = new Uint8Array(512);
  source.set([20, 30, 40, 255]);
  source.set([1, 2, 3, 0], 256);
  const data = new Uint8ClampedArray(24).fill(99);
  unpackPixels(source, 256, true, { width: 1, height: 2, data }, 3, 2);
  assert.deepEqual([...data.slice(8, 12)], [40, 30, 20, 255]);
  assert.deepEqual([...data.slice(20)], [0, 0, 0, 0]);
  assert.ok(
    [...data.slice(0, 8), ...data.slice(12, 20)].every((x) => x === 99),
  );
});

test("watermark follows local brightness and stays white on transparent exports", () => {
  const dark = (...pixels) => useDarkWatermark(new Uint8ClampedArray(pixels));
  assert.ok(dark(240, 240, 240, 255, 100, 100, 100, 255));
  assert.ok(dark(0, 255, 0, 255));
  assert.ok(!dark(35, 35, 35, 255));
  assert.ok(!dark(255, 255, 255, 0));
});

test("fit follows the rotating paths rather than empty bounding box corners", () => {
  const model = parse(
    strToU8(
      "M83\nG0 X10 Y0 Z0.2\nG1 X20 Y10 E1\nG1 X10 Y20 E1\nG1 X0 Y10 E1\nG1 X10 Y0 E1\n",
    ),
  );
  model.framing = slicer(binary).rotationBounds(model);
  assert.equal(model.framing.el, 38);
  assert.ok(model.framing.width > 20 && model.framing.width < 21);
  const span = Math.max(...model.high.map((x, i) => x - model.low[i]));
  assert.ok(span > 20 && span < 21);
  for (const [w, h] of [
    [400, 700],
    [900, 600],
    [600, 320],
    [640, 640],
  ]) {
    const zoom = fitZoom(model, w, h);
    const frame = cameraFrame({ x: 0, y: 0, zoom }, w, h);
    const fill = Math.max(
      model.framing.width / (2 * span * frame.halfWidth),
      model.framing.height / (2 * span * frame.halfHeight),
    );
    assert.ok(Math.abs(fill - (h < 450 ? 0.76 : 0.82)) < 1e-6);
  }
});

test("standard video frames preserve pan and short-side zoom across aspect ratios", () => {
  const cam = { x: 0.32, y: -0.23, zoom: 1.7 };
  for (const [w, h] of [
    [390, 622],
    [844, 320],
    [1200, 800],
  ]) {
    const view = cameraFrame(cam, w, h);
    for (const { width, height } of standardSizes) {
      const frame = cameraFrame(cam, w, h, width, height);
      assert.ok(
        Math.abs(frame.x * frame.halfWidth - cam.x * view.halfWidth) < 1e-10,
      );
      assert.ok(
        Math.abs(frame.y * frame.halfHeight - cam.y * view.halfHeight) < 1e-10,
      );
      assert.equal(
        Math.min(frame.halfWidth, frame.halfHeight),
        Math.min(view.halfWidth, view.halfHeight),
      );
      assert.ok(
        Math.abs(frame.halfWidth / frame.halfHeight - width / height) < 1e-10,
      );
    }
  }
});

test("G-code and BGCode can open up to 1 GiB without changing settings", () => {
  for (const name of ["print.gcode", "print.BGCODE"]) {
    checkFileSize(name, 1024 ** 3);
    assert.throws(() => checkFileSize(name, 1024 ** 3 + 1), /1 GiB/);
  }
  for (const name of ["model.stl", "model.3mf", "model.obj", "model.step"])
    assert.throws(() => checkFileSize(name, 200 * 1024 ** 2 + 1), /200 MiB/);
});

test("loading reports high memory use once at a quarter of device RAM", () => {
  let warnings = 0;
  const warn = () => warnings++;
  const report = memoryWarning(warn, 2);
  report(512 * 1024 ** 2 - 1);
  assert.equal(warnings, 0);
  report(512 * 1024 ** 2);
  report(1024 ** 3);
  assert.equal(warnings, 1);
  const largePathBytes = 5_000_000 * stride * Float32Array.BYTES_PER_ELEMENT;
  memoryWarning(warn, 8)(2 * largePathBytes);
  assert.equal(warnings, 1);
  const model = parse(
    strToU8("M83\nG1 X1 E1\nG1 X2 E1"),
    undefined,
    memoryWarning(warn, 2),
    512 * 1024 ** 2 - 1,
  );
  assert.equal(model.chunks[0].length, stride * (2 + 6));
  assert.equal(warnings, 2);
});

test("8T deck and roof corners use only their assigned tools", async () => {
  const name = "benchy-indx-8t.bgcode";
  const model = parse(
    readFileSync("public/" + name),
    undefined,
    undefined,
    undefined,
    name,
  );
  const deck = new Set(),
    roof = new Set();
  for (const chunk of model.chunks) {
    for (let i = 0; i < chunk.length; i += stride) {
      // Sample the sloping bow deck and the aft roof in model coordinates.
      const x = (chunk[i] + chunk[i + 3]) / 2 - 125;
      const y = (chunk[i + 1] + chunk[i + 4]) / 2 - 110;
      const z = chunk[i + 2];
      const tool = model.tools[chunk[i + 8] % 32];
      if (
        x > 15 &&
        x < 24 &&
        Math.abs(y) < 4 &&
        Math.abs(z - 11.43 - 0.3 * x) < 0.35
      )
        deck.add(tool);
      if (x < -7.5 && z > 36.9 + 0.097 * x && z < 38) roof.add(tool);
    }
  }
  assert.deepEqual([...deck], [1]);
  assert.deepEqual([...roof], [5]);
});

test(
  "public build works offline in Chromium",
  { timeout: 30000 },
  async (t) => {
    const worker = readdirSync("dist/assets").find((name) =>
      /^worker-slicer-.*\.js$/.test(name),
    );
    const policies = readFileSync("dist/_headers", "utf8").split(
      "/assets/worker-slicer-*",
    );
    assert.equal(policies.length, 2);
    assert.doesNotMatch(policies[0], /'unsafe-eval'/);
    const workerPolicy = policies[1].match(/Content-Security-Policy: (.+)/)[1];
    const server = await preview({
      preview: { host: "127.0.0.1", port: 0 },
      plugins: [
        {
          name: "slicer-policy-test",
          configurePreviewServer({ middlewares }) {
            middlewares.use((req, res, next) => {
              if (req.url === "/assets/" + worker) {
                res.setHeader("Content-Security-Policy", workerPolicy);
                res.setHeader("Content-Type", "text/javascript");
                res.end(
                  `
                  if (self.name === "serial" || self.name === "parallel" || self.name === "blocked")
                    Object.defineProperty(navigator,"hardwareConcurrency",{value:self.name === "serial" ? 1 : 4});
                  // Reproduce the Firefox handoff constraint even when Chromium
                  // would deliver a queued message to a newly transferred port.
                  if (self.name === "parallel") {
                    const peers = new WeakMap();
                    const sent = new WeakSet();
                    self.MessageChannel = class extends MessageChannel {
                      constructor() {
                        super();
                        peers.set(this.port1, this.port2);
                        peers.set(this.port2, this.port1);
                      }
                    };
                    self.Worker = class extends Worker {
                      postMessage(data, transfer = []) {
                        for (const port of transfer) {
                          if (sent.has(peers.get(port))) throw Error("Both ends transferred");
                          sent.add(port);
                        }
                        super.postMessage(data, transfer);
                      }
                    };
                  }
                  if (self.name === "blocked") self.Worker = class { constructor(){ throw Error("Blocked"); } };
                ` + readFileSync("dist/assets/" + worker, "utf8"),
                );
                return;
              }
              next();
            });
          },
        },
      ],
    });
    t.after(() => server.close());
    await t.test(
      "source downloads stay outside the offline cache",
      async () => {
        const base = server.resolvedUrls.local[0];
        for (const file of readdirSync("dist", { recursive: true })) {
          assert.ok(statSync("dist/" + file).size <= 25 * 1024 * 1024, file);
        }
        const html = await (await fetch(new URL("/source/", base))).text();
        assert.ok(html.includes('href="https://github.com/e0en/3dpreview"'));
        for (const name of ["web", "importer", "occt"]) {
          const filename = name + ".tar.gz";
          assert.ok(html.includes('href="' + filename + '"'));
          const res = await fetch(new URL("/source/" + filename, base), {
            method: "HEAD",
          });
          assert.equal(res.status, 200);
          assert.ok(Number(res.headers.get("content-length")) > 100000);
        }
        assert.doesNotMatch(
          readFileSync("dist/sw.js", "utf8"),
          /\.tar\.gz|StackableLabeledBin/,
        );
        assert.match(
          readFileSync("dist/licenses.txt", "utf8"),
          /Open CASCADE exception/,
        );
        assert.match(
          readFileSync("dist/agpl.txt", "utf8"),
          /GNU AFFERO GENERAL PUBLIC LICENSE/,
        );
      },
    );
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
    });
    t.after(() => browser.close());
    await t.test(
      "the startup indicator paints before the app and stylesheet arrive",
      async (t) => {
        const page = await browser.newPage({ serviceWorkers: "block" });
        t.after(() => page.close());
        const { promise, resolve } = Promise.withResolvers();
        await page.route(/\.(css|js)$/, async (route) => {
          await promise;
          await route.continue();
        });
        try {
          await page.goto(server.resolvedUrls.local[0], {
            waitUntil: "commit",
          });
          await page.locator("#startup").waitFor({ timeout: 5000 });
          await page.waitForFunction(
            () => performance.getEntriesByName("first-contentful-paint").length,
            undefined,
            { timeout: 5000 },
          );
          assert.equal(await page.locator("canvas").count(), 0);
        } finally {
          resolve();
        }
        await page.locator("canvas").first().waitFor();
        assert.equal(await page.locator("#startup").count(), 0);
      },
    );
    await t.test(
      "only the initial Benchy warms slicer files before the app runs",
      async (t) => {
        const page = await browser.newPage({ serviceWorkers: "block" });
        t.after(() => page.close());
        await page.route("**/assets/index-*.js", (route) =>
          route.fulfill({ contentType: "text/javascript", body: "" }),
        );
        await page.addInitScript(() => {
          window.warmed = [];
          window.fetch = async (url) => {
            window.warmed.push(url);
            return new Response();
          };
        });
        async function warmed(query = "") {
          await page.goto(server.resolvedUrls.local[0] + query);
          return page.evaluate(() => window.warmed.sort());
        }
        const files = await warmed();
        for (const prefix of [
          "worker-slicer",
          "core",
          "slice",
          "rolldown-runtime",
          "manifold",
        ])
          assert.ok(
            files.some((path) => path.startsWith("/assets/" + prefix + "-")),
            prefix,
          );
        assert.equal(files.length, 5);
        for (const path of files) assert.ok(statSync("dist" + path).isFile());
        assert.deepEqual(await warmed("?demo=benchy-indx-8t"), []);
        assert.deepEqual(await warmed("?share=example"), []);
        await page.evaluate(() => localStorage.setItem("demo", "gridfinity"));
        assert.deepEqual(await warmed(), []);
        await page.evaluate(() => {
          localStorage.setItem("demo", "benchy");
          localStorage.setItem("lastView", "file");
        });
        assert.deepEqual(await warmed(), []);
        assert.deepEqual(await warmed("?demo=benchy"), files);
      },
    );
    await t.test(
      "the demo and textures download while WebGPU starts",
      async (t) => {
        const page = await browser.newPage({
          serviceWorkers: "block",
          userAgent: devices["iPhone 13"].userAgent,
          viewport: { width: 375, height: 812 },
          hasTouch: true,
        });
        t.after(() => page.close());
        const coreRequests = [];
        page.on("request", (request) => {
          if (/\/fdm_preview-.*\.wasm$/.test(request.url()))
            coreRequests.push(request.url());
        });
        await page.addInitScript(() => {
          window.Worker = class extends Worker {
            constructor(...args) {
              super(...args);
              this.addEventListener("message", ({ data }) => {
                if (data.model) window.demoParsed = true;
              });
            }
          };
          const adapter = new Promise((resolve) => {
            window.finishAdapter = () => resolve(null);
          });
          Object.defineProperty(navigator, "gpu", {
            value: { requestAdapter: () => adapter },
          });
        });
        await Promise.all([
          page.waitForResponse("**/benchy-indx-8t.bgcode"),
          page.waitForResponse("**/assets/studio-*.bin"),
          page.waitForResponse("**/assets/oak-*.webp"),
          page.goto(server.resolvedUrls.local[0] + "?demo=benchy-indx-8t"),
        ]);
        await page.getByText("Preparing preview…").waitFor();
        await page.waitForFunction(() => window.demoParsed);
        assert.equal(coreRequests.length, 1);
        const chooser = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "Open file" }).tap();
        assert.equal(
          await (await chooser).element().getAttribute("accept"),
          "application/octet-stream",
        );
        await page.evaluate(() => window.finishAdapter());
        await page
          .getByText(/WebGPU found no compatible graphics adapter/)
          .waitFor();
        const url = page.url();
        await page
          .getByRole("alert")
          .getByRole("button", { name: "Reload" })
          .tap();
        await page.waitForFunction(
          () => performance.getEntriesByType("navigation")[0].type === "reload",
        );
        assert.equal(page.url(), url);
        await page.getByText("Preparing preview…").waitFor();
      },
    );
    await t.test("demo links open the selected model offline", async () => {
      const page = await browser.newPage({
        viewport: { width: 375, height: 812 },
      });
      const base = server.resolvedUrls.local[0];
      await page.goto(base);
      await page.evaluate(async () => {
        localStorage.setItem("demo", "gridfinity");
        await navigator.serviceWorker.ready;
      });
      await page.context().setOffline(true);
      for (const { id } of demos) {
        await page.goto(base + "?demo=" + id);
        assert.equal(await page.getByLabel("Demo model").inputValue(), id);
        assert.equal(await page.locator("dialog[open]").count(), 0);
      }
      await page.goto(base + "?demo=multicolor&extra=private");
      await page.evaluate(() => {
        navigator.clipboard.writeText = async (value) => {
          window.copied = value;
        };
      });
      await page.getByRole("button", { name: "Copy demo link" }).click();
      assert.equal(
        await page.evaluate(() => window.copied),
        base + "?demo=benchy-indx-8t",
      );
      assert.equal(
        await page.getByLabel("Demo model").inputValue(),
        "benchy-indx-8t",
      );
      await page.evaluate(() => localStorage.setItem("demo", "gridfinity"));
      await page.goto(base + "?demo=unknown");
      assert.equal(
        await page.getByLabel("Demo model").inputValue(),
        "gridfinity",
      );
      await page.close();
    });
    await t.test(
      "first visit shows a short introduction and About stays available offline",
      async () => {
        const intro = await browser.newPage({
          viewport: { width: 375, height: 812 },
        });
        await intro.goto(server.resolvedUrls.local[0]);
        assert.equal(
          await intro.getByLabel("Demo model").inputValue(),
          "benchy",
        );
        assert.equal(
          await intro
            .locator("header")
            .getByRole("button", { name: "Slice settings" })
            .count(),
          0,
        );
        const dialog = intro.getByRole("dialog", { name: "3DPreview" });
        const extraLinks = dialog.locator(
          'a[href="/gallery/"], a[href="/about/"]',
        );
        await dialog.waitFor();
        assert.equal(await dialog.getByText("Limitations").count(), 0);
        await dialog.getByText("Files stay on your device.").waitFor();
        assert.equal(await dialog.getByText(/last (file )?preview/).count(), 0);
        await dialog.getByText(/does not check printability/).waitFor();
        await dialog
          .getByText("Never share renders as photos of prints.")
          .waitFor();
        await dialog
          .getByText(/independent project unaffiliated with Prusa Research/)
          .waitFor();
        await dialog.getByRole("button", { name: "Open file" }).waitFor();
        assert.ok(
          await dialog.evaluate((el) => el.scrollHeight <= el.clientHeight),
        );
        await dialog.getByRole("button", { name: "Get started" }).click();
        await intro.getByRole("button", { name: "Scene", exact: true }).click();
        await intro.evaluate(async () => {
          await navigator.serviceWorker.ready;
        });
        await intro.context().setOffline(true);
        await intro.reload();
        await intro
          .getByRole("button", { name: "Settings", exact: true })
          .click();
        const settings = intro.getByRole("dialog", { name: "Settings" });
        await settings.getByText(/In Safari/).waitFor();
        await settings.getByText(/In Chrome/).waitFor();
        const about = intro.getByRole("button", { name: "About" });
        await about.waitFor();
        assert.equal(await dialog.isVisible(), false);
        await about.click();
        await dialog.getByText("Limitations").waitFor();
        assert.equal(await extraLinks.count(), 0);
        await dialog
          .getByRole("listitem")
          .filter({ hasText: "Mixed colors" })
          .waitFor();
        assert.equal(
          await dialog
            .locator(".intro")
            .evaluate(
              (p) =>
                p.clientHeight <=
                Math.ceil(parseFloat(getComputedStyle(p).lineHeight)),
            ),
          true,
        );
        assert.equal(
          await dialog.getByText(/Development note|AI coding tools/).count(),
          0,
        );
        await dialog
          .getByText(
            "This is an independent project unaffiliated with Prusa Research or Printables.",
          )
          .waitFor();
        assert.equal(
          await dialog.getByText("Credits", { exact: true }).count(),
          0,
        );
        assert.equal(
          await dialog.getByRole("heading", { name: /Open source/ }).count(),
          0,
        );
        await dialog
          .getByText(/Never share renders as photos of prints/)
          .waitFor();
        assert.equal(
          await dialog
            .getByRole("link", { name: /GitHub|Source code/ })
            .count(),
          1,
        );
        assert.equal(
          await dialog
            .getByRole("link", { name: "Source code on GitHub" })
            .getAttribute("href"),
          "https://github.com/e0en/3dpreview",
        );
        const [licenses] = await Promise.all([
          intro.waitForEvent("popup"),
          dialog.getByRole("link", { name: "Third-party licenses" }).click(),
        ]);
        assert.match(await licenses.locator("body").innerText(), /manifold-3d/);
        await licenses.close();
        await intro.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await intro
          .locator(".caption")
          .getByText("Credits", { exact: true })
          .click();
        await intro
          .locator(".caption")
          .getByText(/Simplified for preview/)
          .waitFor();
        await intro.close();
      },
    );
    await t.test(
      "landscape tools stay in a column and the settings rail reopens either tab",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 844, height: 390 },
        });
        await page.goto(server.resolvedUrls.local[0]);
        const button = (name) =>
          page.getByRole("button", { name, exact: true });
        await button("Get started").click();
        const toggle = button("Toggle settings");
        const panel = page.locator("aside .settings");
        const canvas = page.locator("canvas");
        for (const width of [844, 568]) {
          await page.setViewportSize({ width, height: 320 });
          const collapsed = await canvas.boundingBox();
          for (const tab of ["Scene", "Filament"]) {
            await button(tab).click();
            assert(await panel.isVisible());
            assert((await canvas.boundingBox()).width < collapsed.width);
            const tools = await page
              .locator(".tools button")
              .evaluateAll((buttons) =>
                buttons.map((b) => b.getBoundingClientRect().left),
              );
            assert.equal(new Set(tools).size, 1);
            await toggle.click();
            assert.equal(await panel.isVisible(), false);
            assert.deepEqual(await canvas.boundingBox(), collapsed);
          }
        }
        await page.close();
      },
    );
    await t.test(
      "Korean follows the browser and language overrides persist offline",
      async () => {
        const page = await browser.newPage({
          locale: "ko-KR",
          viewport: { width: 375, height: 812 },
        });
        const click = (name) =>
          page.getByRole("button", { name, exact: true }).click();
        await page.goto(server.resolvedUrls.local[0]);
        await click("시작하기");
        assert.equal(await page.locator("html").getAttribute("lang"), "ko");
        await click("장면");
        await click("커팅 매트");
        await click("설정");
        await page.getByLabel("언어", { exact: true }).selectOption("en");
        await click("Close");
        assert.equal(
          await page.getByTitle("Cutting mat").getAttribute("aria-pressed"),
          "true",
        );
        await page.evaluate(() =>
          navigator.serviceWorker.ready.then(() => true),
        );
        await page.context().setOffline(true);
        await page.reload();
        await click("Settings");
        await page.getByLabel("Language", { exact: true }).selectOption("auto");
        await click("앱 정보");
        await page.getByText("제한 사항").waitFor();
        await page.getByText(/필라멘트 탭에서 색상 혼합/).waitFor();
        assert.equal(
          await page
            .getByRole("link", { name: /렌더링 갤러리|사용 방법/ })
            .count(),
          0,
        );
        await page.close();
      },
    );
    await t.test(
      "appearance follows the system until explicitly set",
      async () => {
        const page = await browser.newPage({ colorScheme: "dark" });
        await page.goto(server.resolvedUrls.local[0]);
        await page.getByText("Get started").click();
        const picker = page.getByLabel("Appearance");
        const expectTheme = async (theme) => {
          await page.waitForFunction(
            (value) =>
              getComputedStyle(document.documentElement).colorScheme === value,
            theme,
          );
        };
        await expectTheme("dark");
        await page.emulateMedia({ colorScheme: "light" });
        await expectTheme("light");
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
        await picker.selectOption("dark");
        await page.reload();
        await expectTheme("dark");
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
        await picker.selectOption("system");
        await expectTheme("light");
        await page.close();
      },
    );
    await t.test(
      "Mixing swatches and the color mixing switch are independent filament controls",
      async () => {
        const page = await browser.newPage();
        await page.goto(server.resolvedUrls.local[0]);
        await page.getByText("Get started").click();
        const panel = page.locator(".filament");
        const colors = panel.getByRole("group", { name: "Filament colors" });
        const blend = panel.getByRole("switch", {
          name: "Color mixing",
          exact: true,
        });
        assert.deepEqual(await panel.getByRole("switch").allTextContents(), [
          "Silk",
          "Particles",
          "Glitter",
          "Color mixing",
        ]);
        const values = () =>
          panel
            .getByRole("slider")
            .evaluateAll((inputs) => inputs.map((input) => input.value));
        const initial = await values();
        const hex = page.getByLabel("Hex color", { exact: true });
        await blend.click();
        for (const { name, settings } of colorMix) {
          const swatch = colors.getByRole("button", {
            name: "Color mixing · " + name,
          });
          await swatch.click();
          assert.equal(await swatch.getAttribute("aria-pressed"), "true");
          assert.equal(await hex.inputValue(), settings.color);
          assert.deepEqual(await values(), initial);
        }
        assert.equal(await blend.getAttribute("aria-checked"), "true");
        await blend.click();
        await colors
          .getByRole("button", { name: "Color mixing · Cyan" })
          .click();
        assert.equal(await blend.getAttribute("aria-checked"), "false");
        assert.equal(await hex.inputValue(), "#00BBD6");
        await page.close();
      },
    );
    await t.test("preset icons stay aligned when labels wrap", async () => {
      const page = await browser.newPage();
      await page.goto(server.resolvedUrls.local[0]);
      await page.getByText("Get started").click();
      for (const viewport of [
        { width: 1280, height: 900 },
        { width: 600, height: 400 },
      ]) {
        await page.setViewportSize(viewport);
        await page
          .getByRole("button", { name: "Filament", exact: true })
          .click();
        await page.evaluate(() => document.fonts.ready);
        const tops = await page
          .locator(".presets .orb")
          .evaluateAll((icons) =>
            icons.map((icon) => icon.getBoundingClientRect().top),
          );
        assert.equal(tops.length, 8);
        assert.equal(new Set(tops.slice(4)).size, 1);
      }
      await page.close();
    });
    await t.test(
      "filament and scene share swatch alignment and spacing",
      async () => {
        const page = await browser.newPage();
        await page.goto(server.resolvedUrls.local[0]);
        await page.getByText("Get started").click();
        for (const width of [1280, 320, 500]) {
          await page.setViewportSize({ width, height: 812 });
          const palette = async (tab) => {
            await page.getByRole("button", { name: tab, exact: true }).click();
            const colors = page.locator(".colors");
            const row = await colors.boundingBox();
            const swatches = await colors
              .locator(":scope > button")
              .evaluateAll((buttons) =>
                buttons.map((button) =>
                  button.getBoundingClientRect().toJSON(),
                ),
              );
            const first = swatches[0];
            const last = swatches.at(-1);
            assert.equal(swatches.length, tab === "Filament" ? 17 : 5);
            for (const [i, swatch] of swatches.entries()) {
              if (!i) continue;
              const prev = swatches[i - 1];
              const wrap = prev.right + 6 + swatch.width > row.x + row.width;
              assert.equal(swatch.x, wrap ? first.x : prev.right + 6);
              assert.equal(swatch.y, wrap ? prev.bottom + 6 : prev.y);
            }
            const picker = await colors
              .locator(".hex:last-child")
              .boundingBox();
            const icon = await colors.locator(".pick").boundingBox();
            assert.equal(icon.width, first.width);
            assert.equal(icon.height, first.height);
            assert.equal(picker.height, first.height);
            const fits = last.right + 6 + picker.width <= row.x + row.width;
            assert.equal(picker.x, fits ? last.right + 6 : first.x);
            assert.equal(picker.y, fits ? last.y : last.bottom + 6);
            return swatches.map(({ x, width, height }) => ({
              x,
              width,
              height,
            }));
          };
          const filament = await palette("Filament");
          const scene = await palette("Scene");
          assert.deepEqual(scene, filament.slice(0, 5));
          const surface = await page
            .locator(".surfaces b")
            .first()
            .boundingBox();
          assert.equal(scene[0].x, surface.x);
          assert.ok(Math.abs(surface.width / surface.height - 4 / 3) < 0.01);
        }
        await page.close();
      },
    );
    await t.test(
      "background swatches show names on hover and separate materials",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 320, height: 812 },
        });
        await page.goto(server.resolvedUrls.local[0]);
        await page.getByText("Get started").click();
        await page.getByRole("button", { name: "Scene", exact: true }).click();
        const colors = page.getByRole("group", { name: "Background color" });
        const materials = page.getByRole("group", {
          name: "Background material",
        });
        const swatches = colors.locator(":scope > button");
        assert.deepEqual(await swatches.allInnerTexts(), Array(5).fill(""));
        const tops = await swatches.evaluateAll((nodes) =>
          nodes.map((node) => node.getBoundingClientRect().top),
        );
        assert.equal(new Set(tops).size, 1);
        const sage = colors.getByRole("button", { name: "Sage" });
        assert.equal(await sage.getAttribute("title"), "Sage");
        await sage.click();
        assert.equal(
          await materials.getByRole("button", { pressed: true }).count(),
          0,
        );
        await materials.getByRole("button", { name: "Oak desk" }).click();
        assert.equal(await sage.getAttribute("aria-pressed"), "false");
        await page.close();
      },
    );
    await t.test(
      "filament and paper share favorite colors but keep separate selections",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 375, height: 812 },
        });
        await page.goto(server.resolvedUrls.local[0]);
        const click = (name) =>
          page.getByRole("button", { name, exact: true }).click();
        await click("Get started");
        await click("Filament");
        await click("Matte");
        await click("Glossy");
        const filament = page.getByLabel("Hex color", { exact: true });
        await filament.fill("#abc");
        await filament.press("Enter");
        assert.equal(await filament.inputValue(), "#AABBCC");
        await click("Favorite color");
        await click("Scene");
        assert.equal(
          await page
            .getByRole("button", { name: "White", exact: true })
            .count(),
          0,
        );
        await click("Charcoal");
        const paper = page.getByLabel("Hex background color");
        assert.equal(await paper.inputValue(), "#303239");
        await click("#AABBCC");
        assert.equal(await paper.inputValue(), "#AABBCC");
        assert.equal(
          await page.locator(".colors > button[aria-pressed=true]").count(),
          0,
        );
        await click("Glass");
        const saved = page.getByRole("group", { name: "Favorite colors" });
        assert.equal(
          await saved.getByRole("button", { pressed: true }).count(),
          0,
        );
        await paper.press("Enter");
        assert.equal(
          await page.locator(".surfaces [aria-pressed=true]").count(),
          0,
        );
        await click("Favorite color");
        assert.equal(await saved.count(), 0);
        await paper.fill("ffffff");
        await paper.press("Enter");
        assert.equal(await paper.inputValue(), "#FFFFFF");
        await paper.fill("123");
        await paper.press("Escape");
        assert.equal(await paper.inputValue(), "#FFFFFF");
        await click("Filament");
        assert.equal(await filament.inputValue(), "#AABBCC");
        await page.close();
      },
    );
    await t.test(
      "removing a favorite leaves the active color and background unchanged",
      async () => {
        const page = await browser.newPage();
        await page.goto(server.resolvedUrls.local[0]);
        const button = (name) =>
          page.getByRole("button", { name, exact: true });
        await button("Get started").click();
        const hex = page.getByLabel("Hex color", { exact: true });
        for (const color of ["#123456", "#ABCDEF"]) {
          await hex.fill(color);
          await hex.press("Enter");
          await button("Favorite color").click();
        }
        const remove = button("Remove favorite #123456");
        assert.equal(
          await remove.evaluate((el) => getComputedStyle(el).opacity),
          "0",
        );
        await button("#123456").hover();
        assert.equal(
          await remove.evaluate((el) => getComputedStyle(el).opacity),
          "1",
        );
        await remove.click();
        assert.equal(await hex.inputValue(), "#ABCDEF");
        assert.equal(await button("#123456").count(), 0);
        await button("Scene").click();
        await button("Oak desk").click();
        await button("#ABCDEF").focus();
        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
        assert.equal(
          await button("Oak desk").getAttribute("aria-pressed"),
          "true",
        );
        assert.equal(
          await page.getByRole("group", { name: "Favorite colors" }).count(),
          0,
        );
        await page.reload();
        assert.equal(
          await page.evaluate(() => localStorage.getItem("favorites")),
          "",
        );
        await page.close();
      },
    );
    await t.test(
      "model information stays unboxed and contrasts with custom backgrounds",
      async () => {
        const page = await browser.newPage({ colorScheme: "dark" });
        await page.goto(server.resolvedUrls.local[0]);
        await page.getByText("Get started").click();
        await page.getByRole("button", { name: "Scene", exact: true }).click();
        const paper = page.getByLabel("Hex background color");
        const caption = page.locator(".caption");
        assert.equal(
          await caption.evaluate((el) => getComputedStyle(el).textShadow),
          "none",
        );
        assert.equal(
          await caption
            .locator("svg")
            .first()
            .evaluate((el) => getComputedStyle(el).filter),
          "none",
        );
        assert.equal(
          await caption.evaluate((el) => getComputedStyle(el).backgroundColor),
          "rgba(0, 0, 0, 0)",
        );
        for (const [hex, lightText] of [
          ["0000FF", true],
          ["00FF00", false],
        ]) {
          await paper.fill(hex);
          await paper.press("Enter");
          const colors = await caption
            .locator(".demo-picker, summary")
            .evaluateAll((els) => els.map((el) => getComputedStyle(el).color));
          assert.equal(colors.length, 2);
          for (const color of colors)
            assert.equal(color === "rgb(255, 255, 255)", lightText);
        }
        await page.close();
      },
    );
    await t.test(
      "saved scenes restore only the lighting, background and camera across models",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
        });
        page.setDefaultTimeout(5000);
        const button = (name) =>
          page.getByRole("button", { name, exact: true });
        const base = server.resolvedUrls.local[0];
        await page.goto(base + "?demo=benchy");
        await button("Scene").click();
        const paper = page.getByLabel("Hex background color");
        await paper.fill("#bcd");
        await paper.press("Enter");
        await button("Side light").click();
        const temp = page.getByLabel("Color temperature");
        const intensity = page.getByLabel("Light intensity");
        await temp.press("ArrowLeft");
        await intensity.press("ArrowRight");
        const dof = page.getByRole("switch", { name: "Depth of field" });
        assert.equal(await dof.getAttribute("aria-checked"), "false");
        await dof.click();
        const blur = page.getByLabel("Blur strength");
        const picker = button("Pick focus on model");
        assert.equal(await picker.count(), 1);
        assert.equal(await page.getByLabel("Focus position").count(), 0);
        assert.equal(await blur.inputValue(), "1.5");
        await blur.press("ArrowRight");
        await dof.click();
        assert.equal(await picker.count(), 0);
        await dof.click();
        await page.getByTitle("Zoom in (+)").click();
        const canvas = page.locator("canvas").first();
        assert.equal(await canvas.getAttribute("data-zoom"), "1.200");
        await button("Save current scene").click();
        const input = page.getByLabel("Scene name");
        await input.fill("  Product  ");
        await button("Save").click();
        await page.goto(base + "?demo=gridfinity");
        await button("Filament").click();
        await button("Matte").click();
        await button("Scene").click();
        await button("Saved scenes 1").click();
        await page.getByTitle("Product", { exact: true }).click();
        assert.equal(await canvas.getAttribute("data-zoom"), "1.200");
        assert.equal(await paper.inputValue(), "#BBCCDD");
        assert.equal(await dof.getAttribute("aria-checked"), "true");
        assert.equal(await blur.inputValue(), "1.6");
        assert.equal(await picker.getAttribute("aria-pressed"), "false");
        assert.equal(await temp.inputValue(), "6400");
        assert.equal(await intensity.inputValue(), "101");
        assert.equal(
          await button("Side light").getAttribute("aria-pressed"),
          "true",
        );
        await button("Filament").click();
        assert.equal(
          await button("Matte").getAttribute("aria-pressed"),
          "true",
        );
        await button("Scene").click();
        await button("Saved scenes 1").click();
        await button("Scene options Product").click();
        await button("Rename").click();
        await input.fill("Detail");
        await input.press("Enter");
        await button("Save current scene").click();
        await input.fill("Detail");
        assert.ok(await button("Save").isDisabled());
        await input.press("Escape");
        await button("Oak desk").click();
        await button("Scene options Detail").click();
        page.once("dialog", (d) => d.accept());
        await button("Update").click();
        await button("Ivory").click();
        await page.getByTitle("Detail", { exact: true }).click();
        assert.equal(
          await button("Oak desk").getAttribute("aria-pressed"),
          "true",
        );
        await button("Scene options Detail").click();
        page.once("dialog", (d) => d.accept());
        await button("Delete").click();
        await button("Save current scene").waitFor();
        assert.equal(await button("Saved scenes 1").count(), 0);
        await page.close();
      },
    );
    await t.test(
      "a failed scene save keeps the draft and existing scenes",
      async () => {
        const page = await browser.newPage();
        page.setDefaultTimeout(5000);
        await page.goto(server.resolvedUrls.local[0] + "?demo=benchy");
        await page.evaluate(() => {
          localStorage.setItem(
            "savedScenes:v1",
            JSON.stringify([
              null,
              {
                name: "Legacy",
                bg: "Removed",
                light: "Removed",
                cam: { zoom: 0 },
              },
            ]),
          );
          const set = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (key === "savedScenes:v1")
              throw new DOMException("Quota exceeded", "QuotaExceededError");
            set.call(this, key, value);
          };
        });
        const click = (name) =>
          page.getByRole("button", { name, exact: true }).click();
        await click("Scene");
        await click("Saved scenes 1");
        await page.getByTitle("Legacy", { exact: true }).click();
        assert.equal(
          await page.locator(".lights [aria-pressed=true]").innerText(),
          "Studio",
        );
        assert.equal(
          await page
            .locator(".colors > button[aria-pressed=true]")
            .getAttribute("title"),
          "Studio",
        );
        await click("Save current scene");
        const input = page.getByLabel("Scene name");
        await input.fill("Pending");
        await click("Save");
        await page
          .getByText("Could not save scenes. Check browser storage.")
          .waitFor();
        assert.equal(await input.inputValue(), "Pending");
        assert.equal(await page.locator(".scene-item").count(), 1);
        await page.close();
      },
    );
    await t.test(
      "lighting choices are independent of the background",
      async () => {
        const view = await browser.newPage();
        await view.goto(server.resolvedUrls.local[0]);
        await view.getByText("Get started").click();
        await view.getByRole("button", { name: "Scene", exact: true }).click();
        const temperature = view.getByRole("slider", {
          name: "Color temperature",
        });
        const intensity = view.getByRole("slider", { name: "Light intensity" });
        assert.equal(await temperature.inputValue(), "6500");
        assert.equal(await intensity.inputValue(), "100");
        await temperature.press("ArrowLeft");
        await intensity.press("ArrowRight");
        const lights = view.getByRole("group", { name: "Lighting" });
        const selected = lights.locator('[aria-pressed="true"]');
        assert.equal(await selected.innerText(), "Studio");
        for (const name of ["Softbox", "Side light", "Studio"]) {
          await lights.getByRole("button", { name }).click();
          assert.equal(await selected.innerText(), name);
          assert.equal(await temperature.inputValue(), "6400");
          assert.equal(await intensity.inputValue(), "101");
          assert.equal(
            await view.locator('.surfaces [aria-pressed="true"]').innerText(),
            "Cutting mat",
          );
        }
        await lights.getByRole("button", { name: "Softbox" }).click();
        await view.getByRole("button", { name: "Reset", exact: true }).click();
        assert.equal(await selected.innerText(), "Softbox");
        assert.equal(await temperature.inputValue(), "6500");
        assert.equal(await intensity.inputValue(), "100");
        await view.close();
      },
    );
    const page = await browser.newPage();
    await page.goto(
      new URL("/licenses.txt", server.resolvedUrls.local[0]).href,
    );
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await page.context().setOffline(true);
    await t.test(
      "offline shares reach only the window holding the one-time key",
      async () => {
        const target = JSON.parse(
          readFileSync("dist/manifest.webmanifest", "utf8"),
        ).share_target;
        assert.equal(target.enctype, "multipart/form-data");
        const { name, accept } = target.params.files[0];
        for (const ext of [
          ".stl",
          ".obj",
          ".step",
          ".stp",
          ".3mf",
          ".gcode",
          ".bgcode",
        ])
          assert.ok(accept.includes(ext));
        async function send(...files) {
          const [redirect] = await Promise.all([
            page.waitForResponse(
              (r) =>
                new URL(r.url()).pathname === target.action &&
                r.status() === 303,
            ),
            page.evaluate(
              async ({ action, method, name, files }) => {
                const body = new FormData();
                for (const filename of files)
                  body.append(name, new File([filename], filename));
                await fetch(action, { method, body });
              },
              { action: target.action, method: target.method, name, files },
            ),
          ]);
          assert.ok(redirect.fromServiceWorker());
          return new URL(redirect.headers().location).searchParams.get("share");
        }
        const a = await send("cube.stl"),
          b = await send("bin.gcode"),
          multi = await send("one.stl", "two.stl");
        const result = await page.evaluate(
          async ({ a, b, multi }) => {
            function claim(id) {
              return new Promise((resolve) => {
                const { port1, port2 } = new MessageChannel();
                port1.onmessage = async ({ data }) => {
                  port1.close();
                  resolve(data && [data.name, await data.text()]);
                };
                navigator.serviceWorker.controller.postMessage(
                  { type: "claim-share", id },
                  [port2],
                );
              });
            }

            return [
              await claim(b),
              await claim(a),
              await claim(a),
              await claim(multi),
            ];
          },
          { a, b, multi },
        );
        assert.deepEqual(result, [
          ["bin.gcode", "bin.gcode"],
          ["cube.stl", "cube.stl"],
          null,
          null,
        ]);
      },
    );
    const read = (name, data, plate, settings, demo, mtl) =>
      page.evaluate(
        ({ worker, name, data, plate, stride, settings, demo, mtl }) =>
          new Promise((resolve, reject) => {
            const job = new Worker("/assets/" + worker, { type: "module" });
            job.onerror = (e) => reject(Error(e.message));
            let prompted = false;
            job.onmessage = ({
              data: { model, progress, needsSettings, ...result },
            }) => {
              if (needsSettings) {
                prompted = true;
                job.postMessage({
                  settings: {
                    nozzle: 0.6,
                    layerHeight: 0.25,
                    spiralVase: false,
                    infillPattern: "Grid",
                    infillDensity: 25,
                  },
                });
                return;
              }
              if (progress) return;
              job.terminate();
              if (!model) return resolve(result);
              const { layers, low, high, chunks } = model;
              resolve({
                prompted,
                layers: layers.length,
                settings: model.sliceSettings,
                repair: model.repair,
                width: chunks[0][(layers[0] - 3) * stride + 6],
                height: chunks[0][(layers[0] - 3) * stride + 7],
                tools: model.tools,
                colors: model.colors,
                low,
                high,
                first: layers[0],
                middle: layers[5] - layers[4],
                spiral:
                  model.sliceSettings?.spiralVase &&
                  (() => {
                    const wall = chunks[0].subarray(layers[2] * stride);
                    for (let i = 0; i < wall.length; i += stride) {
                      if (
                        wall[i + 5] <= wall[i + 2] ||
                        wall[i + 12] !== wall[12]
                      )
                        return false;
                      if (
                        i &&
                        [0, 1, 2].some(
                          (k) => wall[i + k] !== wall[i - stride + k + 3],
                        )
                      )
                        return false;
                    }
                    return (
                      wall[2] === Math.fround(0.6) &&
                      wall[wall.length - stride + 5] === 20
                    );
                  })(),
                frontWalls:
                  name === "fuzzy.3mf"
                    ? [0, 1].map((side) => {
                        let minY = Infinity;
                        for (
                          let i = layers[4] * stride;
                          i < layers[5] * stride;
                          i += stride
                        ) {
                          const x = chunks[0][i] - side * 20;
                          if (x > 0 && x < 10)
                            minY = Math.min(minY, chunks[0][i + 1]);
                        }
                        return minY;
                      })
                    : undefined,
                axes:
                  name.toLowerCase() === "cube.stl"
                    ? [0, 1].map((axis) => {
                        // Only count long strokes through the cube interior, excluding walls.
                        for (
                          let i = layers[4] * stride;
                          i < layers[5] * stride;
                          i += stride
                        ) {
                          const chunk = chunks[0];
                          if (
                            Math.abs(chunk[i + axis + 3] - chunk[i + axis]) >
                              10 &&
                            Math.abs(chunk[i + 1 - axis]) < 8
                          )
                            return true;
                        }
                        return false;
                      })
                    : undefined,
                crossesCenter: chunks.some((chunk) => {
                  for (let i = 0; i < chunk.length; i += stride) {
                    const x = (chunk[i] + chunk[i + 3]) / 2,
                      y = (chunk[i + 1] + chunk[i + 4]) / 2;
                    if (Math.abs(x) < 3 && Math.abs(y) < 3) return true;
                  }
                  return false;
                }),
                finite: chunks.every((c) => c.every(Number.isFinite)),
              });
            };
            job.postMessage({
              mtl: mtl ? new File([mtl], "cube.mtl") : undefined,
              file: demo ? undefined : new File([new Uint8Array(data)], name),
              demo,
              plate,
              settings,
            });
          }),
        {
          worker,
          name,
          data: Array.from(data),
          plate,
          stride,
          settings,
          demo,
          mtl,
        },
      );
    await t.test("the Gridfinity Bin G-code loads offline", async () => {
      const bin = await read("", [], undefined, undefined, "gridfinity");
      assert.equal(bin.settings, undefined);
      assert.equal(bin.layers, 231);
      assert.deepEqual(
        bin.high.map((x, i) => +(x - bin.low[i]).toFixed(1)),
        [41.6, 41.6, 46.2],
      );
      assert.ok(bin.finite);
    });
    await t.test(
      "the cached Benchy demos load with their own tool maps",
      async () => {
        const demo = (id) => read("", [], undefined, undefined, id);
        const single = await demo("benchy");
        assert.deepEqual(single.tools, [0]);
        assert.deepEqual(single.settings, defaults);
        assert.equal(single.layers, 240);
        assert.deepEqual(single.colors, ["#EF663D"]);
        const multi = await demo("benchy-indx-8t");
        assert.equal(multi.layers, 240);
        assert.deepEqual(multi.tools.sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
        assert.deepEqual(multi.colors, [
          "#20212B",
          "#C4C6CE",
          "#FAF9F6",
          "#FF8B16",
          "#FFEB08",
          "#F31A2B",
          "#0086DB",
          "#68D638",
        ]);
        assert.equal(multi.settings, undefined);
      },
    );
    const bytes = readFileSync("test/cube.stl");
    const obj = strToU8(`mtllib cube.mtl
v 0 0 0
v 20 0 0
v 20 20 0
v 0 20 0
v 0 0 20
v 20 0 20
v 20 20 20
v 0 20 20
usemtl red
f 1 4 3 2
f -4 -3 -2 -1
f 1/1 2/2 6/3 5/4
usemtl blue
f 2 3 7 6
f 3 4 8 7
f 4 1 5 8`);
    await t.test(
      "OBJ polygon faces, relative indices and optional MTL colors",
      async () => {
        const result = await read("cube.OBJ", obj);
        assert.equal(result.layers, 100);
        assert.deepEqual(result.high, [20, 20, 20]);
        assert.equal(result.repair, undefined);
        const painted = await read(
          "cube.obj",
          obj,
          undefined,
          undefined,
          undefined,
          "newmtl red\nKd 1 0 0\nnewmtl blue\nKd 0 0 1",
        );
        assert.deepEqual(painted.colors, ["#FF0000", "#0000FF"]);
        assert.deepEqual(painted.tools.sort(), [0, 1]);
        assert.match(
          (await read("bad.obj", strToU8("v 0 0 0\nf 1 2 0"))).error,
          /OBJ/,
        );
      },
    );
    const cube = await read("cube.STL", bytes);
    assert.equal(cube.layers, 100);
    assert.equal(cube.repair, undefined);
    assert.deepEqual(
      cube.high.map((v, i) => v - cube.low[i]),
      [20, 20, 20],
    );
    assert.ok(cube.finite && cube.first > cube.middle && cube.middle > 8);
    assert.ok(cube.crossesCenter);
    assert.deepEqual(cube.settings, {
      nozzle: 0.4,
      layerHeight: 0.2,
      spiralVase: false,
      infillPattern: "Cubic",
      infillDensity: 15,
    });
    await t.test(
      "STL base repair requires a complete footprint and intact sides",
      async () => {
        // A collapsed triangle and a narrow overlapping sliver on the floor.
        const extra = Buffer.alloc(100);
        const floor = [-10, 10, -10, 10, -10, -10, -10, -10, -10];
        for (const [face, x] of [10, 9.98].entries()) {
          floor[6] = x;
          floor.forEach((value, i) =>
            extra.writeFloatLE(value, 50 * face + 12 + i * 4),
          );
        }
        const damaged = Buffer.concat([bytes, extra]);
        damaged.writeUInt32LE(14, 80);
        const repaired = await read("base.stl", damaged);
        assert.equal(repaired.repair, "base");
        assert.equal(repaired.layers, cube.layers);
        assert.deepEqual(repaired.low, cube.low);
        assert.deepEqual(repaired.high, cube.high);
        assert.ok(repaired.finite);

        for (const face of [0, 8]) {
          const offset = 84 + 50 * face;
          const open = Buffer.concat([
            damaged.subarray(0, offset),
            damaged.subarray(offset + 50),
          ]);
          open.writeUInt32LE(13, 80);
          assert.match((await read("open.stl", open)).error, /mesh/);
        }
      },
    );
    await t.test(
      "STL winding repair preserves closed shells and rejects holes",
      async () => {
        const reversed = Buffer.from(bytes);
        // Reverse the first two neighbouring triangles, including the traversal seed.
        for (const offset of [96, 146]) {
          const a = reversed.subarray(offset, offset + 12);
          const b = reversed.subarray(offset + 12, offset + 24);
          const temp = Buffer.from(a);
          a.set(b);
          b.set(temp);
        }
        const repaired = await read("reversed.stl", reversed);
        assert.equal(repaired.repair, "winding");
        assert.equal(repaired.layers, cube.layers);
        assert.deepEqual(repaired.low, cube.low);
        assert.deepEqual(repaired.high, cube.high);
        assert.ok(repaired.finite && repaired.crossesCenter);

        const open = reversed.subarray(0, reversed.length - 50);
        open.writeUInt32LE(11, 80);
        assert.match((await read("open.stl", open)).error, /mesh/);
      },
    );
    await t.test(
      "spiral vase accepts open STL rims but rejects side gaps and partial lids",
      async () => {
        // The cube fixture has eight side triangles followed by the bottom and top pairs.
        const shell = (faces) => {
          const data = Buffer.from(bytes.subarray(0, 84 + 50 * faces));
          data.writeUInt32LE(faces, 80);
          return data;
        };
        const settings = { ...cube.settings, spiralVase: true };
        assert.match(
          (await read("shell.stl", shell(8))).error,
          /Enable Spiral vase/,
        );
        for (const count of [8, 10]) {
          const model = await read(
            "shell.stl",
            shell(count),
            undefined,
            settings,
          );
          assert.equal(model.repair, "vase");
          assert.equal(model.layers, cube.layers);
          assert.ok(model.finite && model.spiral);
          assert.deepEqual(model.low, cube.low);
          assert.deepEqual(model.high, cube.high);
        }
        for (const count of [7, 9, 11]) {
          assert.match(
            (await read("damaged.stl", shell(count), undefined, settings))
              .error,
            /mesh/,
          );
        }
      },
    );
    await t.test(
      "infill changes the core while keeping solid skins",
      async () => {
        const slice = (overrides) =>
          read("cube.stl", bytes, undefined, {
            ...cube.settings,
            ...overrides,
          });
        const hollow = await slice({ infillDensity: 0 });
        const solid = await slice({ infillDensity: 100 });
        const dense = await slice({ infillDensity: 45 });
        assert.ok(
          hollow.middle < cube.middle &&
            cube.middle < dense.middle &&
            dense.middle < solid.middle,
        );
        assert.equal(hollow.first, solid.first);
        assert.equal(hollow.first, cube.first);
        const grid = await slice({ infillPattern: "Grid" });
        const aligned = await slice({ infillPattern: "Aligned" });
        assert.deepEqual(grid.axes, [true, true]);
        assert.deepEqual(aligned.axes, [false, true]);
        const rectilinear = await slice({ infillPattern: "Rectilinear" });
        assert.deepEqual(rectilinear.axes, [true, false]);
        assert.deepEqual(hollow.axes, [false, false]);
        for (const infillPattern of [
          "Triangles",
          "Stars",
          "Cubic",
          "Concentric",
          "Gyroid",
        ]) {
          const model = await slice({ infillPattern });
          assert.ok(
            model.finite && model.middle > hollow.middle,
            infillPattern,
          );
          assert.equal(model.first, cube.first);
        }
        const vase = await slice({ spiralVase: true });
        assert.equal(vase.layers, 100);
        assert.equal(vase.spiral, true);
        assert.ok(vase.first > vase.middle);
        for (const infillDensity of [-1, 1.5, 101])
          assert.match((await slice({ infillDensity })).error, /infill/);
        assert.match(
          (await slice({ infillPattern: "unknown" })).error,
          /pattern/,
        );
      },
    );
    const coarse = await read("cube.stl", bytes, undefined, {
      ...cube.settings,
      nozzle: 0.8,
      layerHeight: 0.4,
    });
    assert.equal(coarse.layers, 50);
    assert.equal(coarse.width, Math.fround(0.9));
    assert.equal(coarse.height, Math.fround(0.4));
    assert.ok(coarse.first < cube.first && coarse.middle < cube.middle);
    const fine = await read("cube.stl", bytes, undefined, {
      ...cube.settings,
      nozzle: 0.25,
      layerHeight: 0.1,
    });
    assert.equal(fine.layers, 200);
    assert.equal(fine.width, 0.28125);
    for (const layerHeight of [0, 0.19, 0.125]) {
      const result = await read("cube.stl", bytes, undefined, {
        ...cube.settings,
        nozzle: 0.25,
        layerHeight,
      });
      assert.match(result.error, /layer height/);
    }
    assert.match(
      (
        await read("cube.stl", bytes, undefined, {
          ...cube.settings,
          nozzle: 0,
          layerHeight: 0.1,
        })
      ).error,
      /nozzle/,
    );
    const fixed = await read(
      "fixed.gcode",
      strToU8(";WIDTH:0.5\n;HEIGHT:0.15\nG1 Z0.15\nG1 X10 E1"),
      undefined,
      coarse.settings,
    );
    assert.equal(fixed.settings, undefined);
    assert.equal(fixed.width, 0.5);
    assert.equal(fixed.height, Math.fround(0.15));
    const api = await init();
    api.setup();
    function stlBytes({ triVerts, vertProperties }) {
      const stl = Buffer.alloc(84 + (50 * triVerts.length) / 3);
      stl.writeUInt32LE(triVerts.length / 3, 80);
      for (let i = 0; i < triVerts.length; i++) {
        for (let axis = 0; axis < 3; axis++)
          stl.writeFloatLE(
            vertProperties[3 * triVerts[i] + axis],
            96 + 50 * Math.floor(i / 3) + 12 * (i % 3) + 4 * axis,
          );
      }

      return stl;
    }
    async function compareWorkers(filename, input, settings = defaults) {
      const results = await page.evaluate(
        async ({ worker, bytes, filename, settings }) => {
          const file = new File([Uint8Array.fromBase64(bytes)], filename);
          const entry = new URL("/assets/" + worker, location.href).href;
          async function slice(name) {
            const job = new Worker(entry, { type: "module", name });
            let completed = false;
            try {
              const model = await new Promise((resolve, reject) => {
                job.onerror = (e) => reject(Error(e.message));
                job.onmessage = ({ data }) => {
                  if (data.progress?.match(/^Slicing layer (\d+) of \1…$/))
                    completed = true;
                  if (data.error) reject(Error(data.error));
                  if (data.model) resolve(data.model);
                };
                job.postMessage({ file, settings });
              });
              const paths = await new Blob(model.chunks).arrayBuffer();
              const digest = await crypto.subtle.digest("SHA-256", paths);
              return {
                completed,
                colorMix: model.colorMix,
                sublayers: model.sublayers,
                beadProfile: model.beadProfile,
                layers: model.layers,
                tools: model.tools,
                colors: model.colors,
                digest: [...new Uint8Array(digest)],
              };
            } finally {
              job.terminate();
            }
          }
          return [
            await slice("serial"),
            await slice("parallel"),
            await slice("blocked"),
          ];
        },
        {
          worker,
          filename,
          settings,
          bytes: Buffer.from(input).toString("base64"),
        },
      );
      const [serial, parallel, blocked] = results;
      assert.deepEqual(blocked, serial);

      assert.ok(parallel.completed);
      assert.deepEqual({ ...parallel, completed: serial.completed }, serial);
      return serial;
    }
    await t.test(
      "parallel slicing preserves all layer boundaries and extrusion runs offline",
      async () => {
        // Leave several whole batches empty between the two shells.
        const sphere = api.Manifold.sphere(5, 80);
        const { triVerts, vertProperties } = sphere
          .add(sphere.translate([0, 0, 20]))
          .getMesh();
        const stl = stlBytes({ triVerts, vertProperties });
        const serial = await compareWorkers("sphere.stl", stl);
        assert.equal(serial.layers.length, 100);
      },
    );
    await t.test(
      "parallel batches preserve painted tool slots and the fuzzy sequence across objects",
      async () => {
        const { triVerts, vertProperties } = api.Manifold.sphere(
          5,
          80,
        ).getMesh();
        const vertices = [],
          triangles = [];
        for (let i = 0; i < vertProperties.length; i += 3)
          vertices.push(
            `<vertex x="${vertProperties[i]}" y="${vertProperties[i + 1]}" z="${vertProperties[i + 2]}"/>`,
          );
        for (let i = 0; i < triVerts.length; i += 3) {
          const color = vertProperties[triVerts[i] * 3 + 2] > 0 ? "8" : "4";
          triangles.push(
            `<triangle v1="${triVerts[i]}" v2="${triVerts[i + 1]}" v3="${triVerts[i + 2]}" slic3rpe:mmu_segmentation="${color}"/>`,
          );
        }
        const mesh = `<mesh><vertices>${vertices.join("")}</vertices><triangles>${triangles.join("")}</triangles></mesh>`;
        const model = await compareWorkers(
          "painted.3mf",
          zipSync({
            "3D/3dmodel.model":
              strToU8(`<model unit="millimeter" xmlns:slic3rpe="http://schemas.slic3r.org/3mf/2017/06">
          <resources><object id="1">${mesh}</object><object id="2">${mesh}</object></resources>
          <build><item objectid="1"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 12 0 2"/></build></model>`),
            "Metadata/Slic3r_PE.config": strToU8(
              "; extruder_colour = #000000;#FF3300\n; fuzzy_skin = all",
            ),
            "Metadata/Slic3r_PE_model.config": strToU8(
              '<config><object id="2"><metadata type="object" key="fuzzy_skin" value="external"/></object></config>',
            ),
          }),
        );
        assert.deepEqual(model.tools, [0, 1]);
        assert.deepEqual(model.colors, ["#000000", "#FF3300"]);
        assert.equal(model.layers.length, 60);
      },
    );
    await t.test(
      "spiral batches keep the seam, angles and cumulative distance continuous",
      async () => {
        const vase = api.Manifold.sphere(8, 112).scale([1, 0.8, 1.5]).getMesh();
        const model = await compareWorkers("vase.stl", stlBytes(vase), {
          ...defaults,
          spiralVase: true,
        });
        assert.equal(model.layers.length, 120);
      },
    );
    await t.test(
      "mixed colors preserve fractional balances and physical sublayer thickness across batches",
      async () => {
        const mesh = api.Manifold.cube([8, 8, 12]).getMesh();
        const vertices = [],
          triangles = [];
        for (let i = 0; i < mesh.vertProperties.length; i += 3) {
          const [x, y, z] = mesh.vertProperties.subarray(i, i + 3);
          vertices.push(`<vertex x="${x}" y="${y}" z="${z}"/>`);
        }
        for (let i = 0; i < mesh.triVerts.length; i += 3) {
          const [a, b, c] = mesh.triVerts.subarray(i, i + 3);
          triangles.push(
            `<triangle v1="${a}" v2="${b}" v3="${c}" slic3rpe:mmu_segmentation="0C"/>`,
          );
        }
        const files = {
          "3D/3dmodel.model":
            strToU8(`<model unit="millimeter" xmlns:slic3rpe="http://schemas.slic3r.org/3mf/2017/06"><resources><object id="1"><mesh>
      <vertices>${vertices.join("")}</vertices><triangles>${triangles.join("")}</triangles></mesh></object></resources>
      <build><item objectid="1"/><item objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 16"/></build></model>`),
        };
        const spectrum = await compareWorkers(
          "spectrum.3mf",
          zipSync({
            ...files,
            "Metadata/Slic3r_PE.config": strToU8("; fuzzy_skin = external"),
            [spectrumSettings]: strToU8(
              JSON.stringify({
                physical_extruders: [
                  { id: 1, color: "#336699" },
                  { id: 2, color: "#FFFF00" },
                ],
                virtual_extruders: [
                  {
                    id: 3,
                    components: [
                      { extruder: 1, ratio: 0.3 },
                      { extruder: 2, ratio: 0.7 },
                    ],
                  },
                ],
              }),
            ),
          }),
        );
        assert.equal(spectrum.colorMix, "spectrum");
        assert.equal(spectrum.layers.length, 120);
        assert.equal(spectrum.tools.length, 2);
        const stacked = await compareWorkers(
          "stacked.3mf",
          zipSync({
            ...files,
            "Metadata/project_settings.config": strToU8(
              JSON.stringify({
                enable_mixed_color_sublayer: "1",
                filament_colour: ["#336699", "#FFFF00", "#FFFFFF"],
                filament_is_mixed: ["0", "0", "1"],
                filament_mixed_components: ["", "", "2,1"],
                filament_mixed_sublayer_ratios: ["", "", "0.7,0.3"],
              }),
            ),
          }),
        );
        assert.equal(stacked.sublayers.length, 1);
        assert.ok(stacked.beadProfile.every(Number.isFinite));
      },
    );
    const frame = api.Manifold.cube([20, 20, 2], true)
      .subtract(api.Manifold.cube([6, 6, 4], true))
      .getMesh();
    const lines = ["solid frame"];
    for (let i = 0; i < frame.triVerts.length; i += 3) {
      lines.push("facet normal 0 0 0", "outer loop");
      for (const index of frame.triVerts.subarray(i, i + 3)) {
        lines.push(
          "vertex " +
            frame.vertProperties.subarray(index * 3, index * 3 + 3).join(" "),
        );
      }
      lines.push("endloop", "endfacet");
    }
    lines.push("endsolid frame");
    const hollow = await read("frame.stl", strToU8(lines.join("\n")));
    assert.equal(hollow.layers, 10);
    assert.equal(hollow.crossesCenter, false);
    const frameBytes = strToU8(lines.join("\n"));
    const gyroid = await read("frame.stl", frameBytes, undefined, {
      ...cube.settings,
      infillPattern: "Gyroid",
    });
    assert.equal(gyroid.crossesCenter, false);
    const invalidVase = await read("frame.stl", frameBytes, undefined, {
      ...cube.settings,
      spiralVase: true,
    });
    assert.match(invalidVase.error, /single continuous contour/);
    const step = readFileSync(
      "node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stp",
    );
    assert.equal(
      (await read("cube.step", step, undefined, coarse.settings)).layers,
      25,
    );
    const tetra = `<mesh><vertices>
    <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/>
    <vertex x="0" y="1" z="0"/><vertex x="0" y="0" z="1"/>
  </vertices><triangles>
    <triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/>
    <triangle v1="0" v2="3" v3="2"/><triangle v1="1" v2="2" v3="3"/>
  </triangles></mesh>`;
    const files = {
      "3D/3dmodel.model": strToU8(`<model unit="centimeter"><resources>
    <object id="1">${tetra}</object>
    <object id="2"><components><component objectid="1"/></components></object>
    </resources><build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 2 0 0"/></build></model>`),
    };
    await t.test("only unsliced imports request slicing settings", async () => {
      for (const [name, data] of [
        ["cube.stl", bytes],
        ["cube.obj", obj],
        ["cube.stp", step],
        ["part.3mf", zipSync(files)],
      ]) {
        const sliced = await read(name, data, undefined, null);
        assert.equal(sliced.prompted, true, name);
        assert.deepEqual(sliced.settings, {
          nozzle: 0.6,
          layerHeight: 0.25,
          spiralVase: false,
          infillPattern: "Grid",
          infillDensity: 25,
        });
      }
      const paths = strToU8("G1 Z0.2\nG1 X10 E1");
      for (const [name, data] of [
        ["part.gcode", paths],
        ["plate.3mf", zipSync({ ...files, "plate.gcode": paths })],
      ]) {
        const saved = await read(name, data, undefined, null);
        assert.equal(saved.prompted, false, name);
        assert.equal(saved.layers, 1);
      }
    });
    await t.test(
      "Prusa fuzzy skin stays on the selected object sharing a tool",
      async () => {
        const slicePair = (project, object, spacing = 0.8) =>
          read(
            "fuzzy.3mf",
            zipSync({
              ...files,
              "3D/3dmodel.model": strToU8(`<model unit="centimeter"><resources>
          <object id="1">${tetra}</object><object id="2">${tetra}</object>
          </resources><build><item objectid="1"/>
          <item objectid="2" transform="1 0 0 0 1 0 0 0 1 2 0 0"/></build></model>`),
              "Metadata/Slic3r_PE.config": strToU8(
                `; fuzzy_skin = ${project}\n; fuzzy_skin_point_dist = ${spacing}\n; fuzzy_skin_thickness = 0.15`,
              ),
              "Metadata/Slic3r_PE_model.config":
                strToU8(`<config><object id="2">
          <metadata type="object" key="fuzzy_skin" value="${object}"/>
          </object></config>`),
            }),
          );
        const smooth = await slicePair("none", "none");
        const right = await slicePair("none", "external");
        const left = await slicePair("external", "none");
        assert.equal(right.first, smooth.first);
        for (const [model, side] of [
          [right, 1],
          [left, 0],
        ]) {
          assert.ok(model.finite);
          assert.equal(model.frontWalls[1 - side], smooth.frontWalls[1 - side]);
          const offset = smooth.frontWalls[side] - model.frontWalls[side];
          assert.ok(offset > 0 && offset <= 0.151);
        }
        assert.ok(
          (await slicePair("none", "external", 0.3)).middle > right.middle,
        );
        assert.equal(
          (await slicePair("none", "external", 0)).middle,
          smooth.middle,
        );
      },
    );
    await t.test("3MF object IDs survive a split UTF-8 character", async () => {
      const prefix = '<model><resources><object id="';
      const xml =
        " ".repeat(1024 ** 2 - prefix.length - 1) +
        prefix +
        '가">' +
        tetra +
        '</object></resources><build><item objectid="가"/></build></model>';
      const result = await read(
        "split.3mf",
        zipSync({ "3D/3dmodel.model": strToU8(xml) }),
      );
      assert.ok(result.layers > 0);
    });
    await t.test(
      "3MF checks the total unpacked size before extraction",
      async () => {
        const zip = zipSync(
          { ...files, "3D/other.model": strToU8("<model/>") },
          { level: 0 },
        );
        // Set the first entry's declared size without allocating a large fixture.
        const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
        const directory = view.getUint32(zip.length - 6, true);
        view.setUint32(directory + 24, 400 * 1024 ** 2, true);
        assert.equal(
          (await read("large.3mf", zip)).error,
          "Unpacked 3MF exceeds 400 MiB.",
        );
      },
    );
    const model = await read("part.3mf", zipSync(files));
    const thin = await read(
      "part.3mf",
      zipSync(files),
      undefined,
      fine.settings,
    );
    assert.ok(thin.layers > model.layers);
    assert.deepEqual(thin.settings, fine.settings);
    assert.ok(model.finite && model.low[0] >= 20 && model.high[0] > 28);
    const clipped = (gap, flap) =>
      zipSync({
        "3D/3dmodel.model":
          strToU8(`<model><resources><object id="1"><mesh><vertices>
      <vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/>
      <vertex x="0" y="0" z="10"/><vertex x="${gap}" y="0" z="10"/><vertex x="0" y="${gap}" z="10"/>
      ${
        flap
          ? `<vertex x="0" y="0" z="${10 + flap}"/>
      <vertex x="0" y="-1" z="0"/><vertex x="0" y="-1" z="1"/>`
          : ""
      }
    </vertices><triangles>
      <triangle v1="0" v2="2" v3="1"/>
      <triangle v1="0" v2="1" v3="4"/><triangle v1="4" v2="3" v3="0"/>
      <triangle v1="1" v2="2" v3="5"/><triangle v1="5" v2="4" v3="1"/>
      <triangle v1="2" v2="0" v3="3"/><triangle v1="3" v2="5" v3="2"/>
      ${
        flap
          ? `<triangle v1="3" v2="4" v3="5"/><triangle v1="3" v2="4" v3="6"/>
      <triangle v1="0" v2="1" v3="7"/><triangle v1="0" v2="8" v3="1"/>
      <triangle v1="0" v2="7" v3="8"/><triangle v1="1" v2="8" v3="7"/>`
          : ""
      }
    </triangles></mesh></object></resources><build><item objectid="1"/></build></model>`),
      });
    const patched = await read("sliver.3mf", clipped(0.1));
    assert.ok(patched.finite);
    assert.equal(patched.repair, "gap");
    assert.match((await read("open.3mf", clipped(1))).error, /mesh/);
    // Goldfish has both a dangling triangle and closed shells sharing an edge.
    const trimmed = await read("flap.3mf", clipped(0.1, 0.1));
    assert.equal(trimmed.repair, "flap");
    assert.ok(trimmed.finite);
    assert.deepEqual(trimmed.high, patched.high);
    assert.match((await read("large-flap.3mf", clipped(0.1, 1))).error, /mesh/);
    const paint = tetra.replace(
      'v3="3"',
      'v3="3" slic3rpe:mmu_segmentation="80C1"',
    );
    const painted = await read(
      "mmu.3mf",
      zipSync({
        "3D/3dmodel.model":
          strToU8(`<model xmlns:slic3rpe="http://schemas.slic3r.org/3mf/2017/06" unit="centimeter"><resources>
        <object id="1">${paint}</object></resources><build><item objectid="1"/></build></model>`),
        "Metadata/Slic3r_PE.config": strToU8(
          "; filament_colour = #FF8000;#FF8000;#FF8000\n; extruder_colour = #000000;#FF3300;#0000FF",
        ),
      }),
    );
    assert.deepEqual(painted.tools.sort(), [0, 1, 2]);
    assert.deepEqual(painted.colors, ["#000000", "#FF3300", "#0000FF"]);
    const bambu = await read(
      "mixed.3mf",
      zipSync({
        "3D/3dmodel.model": strToU8(`<model unit="centimeter"><resources>
          <object id="1">${tetra.replaceAll("<triangle ", '<triangle paint_color="2FFC" ')}</object>
          </resources><build><item objectid="1"/></build></model>`),
        "Metadata/project_settings.config": strToU8(
          JSON.stringify({
            filament_colour: [...Array(34).fill("#FFFFFF"), "#84C7DE"],
          }),
        ),
      }),
    );
    // The interior keeps the object filament, while the surface uses swatch 35.
    assert.deepEqual(bambu.tools.sort(), [0, 34]);
    assert.equal(bambu.colors[34], "#84C7DE");
    assert.ok(bambu.finite);
    const spectrum = await read(
      "spectrum.3mf",
      zipSync({
        "3D/3dmodel.model":
          strToU8(`<model xmlns:slic3rpe="http://schemas.slic3r.org/3mf/2017/06" unit="centimeter">
          <metadata name="slic3rpe:MmPaintingVersion">2</metadata>
          <resources><object id="1">${tetra.replaceAll("<triangle ", '<triangle slic3rpe:mmu_segmentation="09EC" ')}</object></resources>
          <build><item objectid="1"/></build></model>`),
        [spectrumSettings]: strToU8(
          JSON.stringify({
            physical_extruders: [
              { id: 1, color: "#D9D4C4" },
              { id: 2, color: "#3EC0FF" },
            ],
            virtual_extruders: [
              {
                id: 26,
                components: [
                  { extruder: 1, ratio: 0.5 },
                  { extruder: 2, ratio: 0.5 },
                ],
              },
            ],
          }),
        ),
      }),
    );
    assert.deepEqual(spectrum.tools.sort(), [0, 1]);
    assert.deepEqual(spectrum.colors, ["#D9D4C4", "#3EC0FF"]);
    assert.ok(spectrum.finite);
    const assembly = await read(
      "parts.3mf",
      zipSync({
        "3D/3dmodel.model": strToU8(`<model unit="centimeter"><resources>
        <object id="1">${tetra}</object><object id="2">${tetra}</object>
        <object id="3"><components><component objectid="1"/><component objectid="2" transform="1 0 0 0 1 0 0 0 1 2 0 0"/></components></object>
        </resources><build><item objectid="3"/></build></model>`),
        "Metadata/model_settings.config": strToU8(
          '<config><object id="3"><metadata key="extruder" value="2"/><part id="2"><metadata key="extruder" value="5"/></part></object></config>',
        ),
      }),
    );
    assert.deepEqual(assembly.tools, [1, 4]);
    assert.equal(assembly.layers, model.layers);
    const plate = await read(
      "print.gcode.3mf",
      zipSync({
        "Metadata/plate_2.gcode": strToU8("M83\nT1\nG1 X5 E1\nT0\nG1 X10 E1"),
        "Metadata/project_settings.config": strToU8(
          '{"filament_colour":["#AABBCC","#CCCCCC"]}',
        ),
        "Metadata/slice_info.config": strToU8(
          '<config><plate><metadata key="index" value="1"/><filament id="1" color="#000000"/></plate><plate><metadata key="index" value="2"/><filament id="2" color="#111111"/></plate></config>',
        ),
      }),
    );
    assert.deepEqual(plate.tools, [1, 0]);
    assert.deepEqual(plate.colors, ["#AABBCC", "#111111"]);
    files["a.gcode"] = files["b.gcode"] = strToU8("G1 Z0.2\nG1 X10 E1");
    const sliced = zipSync(files);
    assert.deepEqual((await read("part.3mf", sliced)).plates.sort(), [
      "a.gcode",
      "b.gcode",
    ]);
    assert.equal((await read("part.3mf", sliced, "b.gcode")).layers, 1);
    assert.match((await read("broken.stl", new Uint8Array())).error, /mesh/);
  },
);

test("MMU and toolchanger moves keep sparse tool IDs, palette and tower roles", () => {
  const model = parse(
    strToU8(`M83
;TYPE:External perimeter
T3 S1 L0 D0
G1 X1 E1
T-1 ; park
G1 X2 E1
T0
;FLUSH_START
G1 X3 E1
;FLUSH_END
G1 X4 E1
;TYPE:Wipe tower
M1020 S5 H1
G1 X5 E1
T255
G1 X6 E1
M621 S3A
G1 X7 E1
MMU_CHANGE_TOOL TOOL=5
G1 X8 E1
ACTIVATE_EXTRUDER EXTRUDER=extruder
G1 X9 E1
; filament_colour = #111111;#222222;#333333;#444444
; extruder_colour = #FF0000;;;#00FF00
`),
  );
  assert.deepEqual(model.tools, [3, 0, 5]);
  assert.deepEqual(model.colors, ["#FF0000", "#222222", "#333333", "#00FF00"]);
  assert.deepEqual(model.layers, [6 * 7]);
  assert.deepEqual(
    Array.from(model.chunks[0]).filter((_, i) => i % stride === 8),
    [0, 1, 66, 64, 66, 65].flatMap((id) => Array(7).fill(id)),
  );
});

test("a rounded perimeter shares every ring, including the closing seam", () => {
  const {
    chunks: [data],
  } = parse([
    {
      points: [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
      z: 0.2,
      height: 0.2,
      width: 0.45,
      tool: 0,
      closed: true,
    },
  ]);
  // The last move swells before the join. The first narrows and lifts underneath.
  assert.ok(data.at(-stride + 6) > 0.45 && data.at(-stride + 2) > 0.2);
  assert.ok(data[13] < 0.45 && data[5] - data[14] > 0);
  let rounded = false;
  for (let i = 0; i < data.length; i += stride) {
    const j = (i + stride) % data.length;
    assert.deepEqual(data.slice(i + 3, i + 6), data.slice(j, j + 3));
    assert.deepEqual(data.slice(i + 13, i + 15), data.slice(j + 6, j + 8));
    assert.equal(data[i + 10], data[j + 9]);
    if (data[i] > 9.5 && data[i] < 10 && data[i + 1] > 0 && data[i + 1] < 0.5)
      rounded = true;
  }
  assert.ok(rounded);
});

test("sharp turns share a ring but travel, retraction and tool changes separate runs", () => {
  const {
    chunks: [data],
  } = parse(
    strToU8(`M83
G1 X10 E1
;WIDTH:0.6
G1 Y10 E1
G0 X11
G0 X10
G1 X20 E1
G1 E-1
G1 E1
G1 Y20 E1
T1
G1 X30 E1`),
  );
  const corner = 3 * stride;
  assert.equal(data[corner + 10], Math.fround(Math.PI / 4));
  assert.equal(data[corner + 10], data[corner + stride + 9]);
  assert.equal(data[corner + 13], data[corner + stride + 6]);
  assert.deepEqual(
    [3, 4, 11, 18, 25].map((i) => data[i * stride + 12]),
    [0, 0, 1, 2, 3],
  );
});

test("the build and offline cache omit the retired pages", () => {
  const files = readdirSync("dist");
  assert.ok(!files.includes("gallery") && !files.includes("about"));
  for (const file of ["dist/index.html", "dist/sw.js"])
    assert.doesNotMatch(readFileSync(file, "utf8"), /\/(gallery|about)\//);
});

test("social cards are present before the viewer loads", () => {
  const html = readFileSync("dist/index.html", "utf8");
  assert.match(html, /property="og:title"/);
  assert.match(html, /property="og:description"/);
  assert.ok(html.includes('content="https://3dpreview.2501.dev/"'));
  assert.match(
    html,
    /property="og:image"\s+content="https:\/\/3dpreview\.2501\.dev\/share.jpg"/,
  );
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.ok(statSync("dist/share.jpg").size > 0);
});

test("preview sampling tracks display density and both GPU limits", () => {
  assert.deepEqual(previewSize(1260, 845, 1, 1, 4096, "still"), {
    width: 1890,
    height: 1268,
    displayScale: 1.5,
  });
  assert.deepEqual(previewSize(800, 600, 2, 0.9, 4096, "motion"), {
    width: 1440,
    height: 1080,
    displayScale: 1,
  });
  assert.equal(previewSize(4000, 200, 2, 1, 4096, "still").width, 4096);
  const large = previewSize(2800, 2000, 2, 1, 4096, "motion");
  assert.ok(large.width * large.height <= 3500000 + large.width);
  assert.equal(large.displayScale, 1);
});

test("dense stills resolve physical pixels while motion keeps its budget", () => {
  assert.deepEqual(previewSize(924, 1260, 2, 1, 4096, "still"), {
    width: 1848,
    height: 2520,
    displayScale: 1,
  });
  assert.deepEqual(previewSize(924, 1260, 2, 1, 4096, "motion"), {
    width: 1602,
    height: 2185,
    displayScale: 1,
  });
  for (const [ratio, budget] of [
    [1, 3_500_000],
    [1.5, 5_000_000],
    [2, 5_000_000],
  ]) {
    const { width, height } = previewSize(2800, 2000, ratio, 1, 4096, "still");
    assert.ok(Math.abs(width * height - budget) <= width + height);
  }
});

test("motion warms up before reprojection and recovers without oscillating", () => {
  const quality = new MotionQuality();
  const full = quality.settings(true);
  let start = 0;
  function frames(count, duration) {
    for (let i = 0; i < count; i++) {
      quality.sample(start, duration);
      start += duration;
    }
    return quality.settings(true);
  }

  assert.equal(full.prepareTemporal, false);
  assert.deepEqual(frames(1, 100), full);
  assert.deepEqual(frames(7, 18), full);
  start += 500;
  assert.deepEqual(frames(8, 18), full);
  const reduced = frames(1, 18);
  assert.deepEqual(reduced, {
    scale: 0.9,
    prepareTemporal: true,
    temporal: false,
  });
  assert.deepEqual(frames(7, 18), reduced);
  const temporal = frames(1, 18);
  assert.equal(temporal.temporal, true);
  assert.deepEqual(frames(30, 11), temporal);
  assert.deepEqual(quality.settings(false), full);
  assert.deepEqual(frames(9, 8), temporal);
  assert.deepEqual(frames(1, 8), reduced);
  assert.deepEqual(frames(10, 11), full);
});

test("batched GPU notifications allow bounded motion and preserve full quality", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const queue = new MotionQueue(true);
  const quality = new MotionQuality();
  const full = quality.settings(true);
  const errors = [];
  const track = () => {
    const work = Promise.withResolvers();
    queue.track(work.promise, quality, now, (err) => errors.push(err));
    return work;
  };

  for (let batch = 0; batch < 4; batch++) {
    const work = [];
    for (let i = 0; i < 6; i++) {
      assert.equal(queue.pending, undefined);
      work.push(track());
      now += 100 / 6;
    }
    work.forEach((w) => w.resolve());
    await Promise.all(work.map((w) => w.promise));
  }
  assert.deepEqual(quality.settings(true), full);

  const backlog = Array.from({ length: 8 }, track);
  const blocked = queue.pending;
  assert.ok(blocked);
  now += 320;
  backlog[0].resolve();
  await blocked;
  assert.equal(queue.pending, undefined);
  const next = track();
  assert.ok(queue.pending);
  backlog.slice(1).forEach((w) => w.resolve());
  await Promise.all(backlog.map((w) => w.promise));
  assert.equal(quality.settings(true).scale, 0.9);
  assert.deepEqual(quality.settings(false), full);
  next.reject("lost");
  await Promise.resolve();
  assert.deepEqual(errors, ["lost"]);
  assert.equal(queue.pending, undefined);
});

test("prompt GPU notifications still gate every motion frame", async () => {
  const queue = new MotionQueue(false);
  const work = Promise.withResolvers();
  queue.track(
    work.promise,
    new MotionQuality(),
    performance.now(),
    assert.fail,
  );
  const blocked = queue.pending;
  assert.ok(blocked);
  work.resolve();
  await blocked;
  assert.equal(queue.pending, undefined);
});

test("native previews keep MSAA when readback fits the 30 fps budget", () => {
  const quality = new MotionQuality(false, 30);
  for (let i = 0; i < 30; i++) quality.sample(i * 28, 28);
  assert.equal(quality.settings(true).scale, 1);
  for (let i = 0; i < 16; i++) quality.sample(840 + i * 48, 48);
  assert.equal(quality.settings(true).temporal, true);
  assert.equal(quality.settings(false).temporal, false);
});

test("the fixed PLA cylinder is independent of user models and regenerated after upload", () => {
  const { model, view } = benchmarkScene();
  assert.equal(model.layers.length, 64);
  assert.equal(model.chunks[0].length, 4096 * stride);
  assert.equal(view.materials[0].clear, 0);
  assert.equal(view.layer, 64);
  assert.equal(layerHeights(model).at(-1), 16);
  model.chunks.length = 0;
  assert.equal(benchmarkScene().model.chunks.length, 1);
});

test("fixed-scene timing ignores warmup and stops after two very slow samples", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const durations = [250, 2, 80, 3, 300, 60, 70];
  const draw = async () => {
    now += durations.shift();
  };
  assert.deepEqual(await measure(draw), [2, 80, 3]);
  assert.deepEqual(await measure(draw), [60, 70]);
  assert.equal(await measure(async () => {}), undefined);
  assert.deepEqual([2.4, 19.9, 20, 28.2].map(grade), [
    "standard",
    "standard",
    "low",
    "low",
  ]);
});

test("hardware grading reuses only recent matching scores and handles unreliable timing", async (t) => {
  const data = new Map();
  for (const [name, value] of Object.entries({
    document: { hidden: false },
    localStorage: {
      getItem: (k) => data.get(k),
      setItem: (k, v) => data.set(k, v),
    },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  let now = 1;
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  const run = async () => {
    calls++;
    return [2, 80, 3];
  };
  const a = { vendor: "a" },
    b = { vendor: "b" };
  assert.equal(await hardwareGrade(a, false, run), "standard");
  assert.equal(await hardwareGrade(a, false, run), "standard");
  assert.equal(calls, 1);
  assert.equal(await hardwareGrade(b, true, run), "standard");
  assert.equal(calls, 1);
  assert.equal(await hardwareGrade(b, false, async () => [24, 25, 26]), "low");
  now += 7 * 86400000;
  assert.equal(await hardwareGrade(b, false, run), "standard");
  assert.equal(calls, 2);
  assert.equal(
    await hardwareGrade(a, false, async () => {
      throw Error();
    }),
    "standard",
  );
  assert.equal(
    await hardwareGrade({ isFallbackAdapter: true }, false, run),
    "low",
  );
  assert.equal(calls, 2);
});

test("a complex model only lowers automatic still quality on low-end hardware", () => {
  assert.equal(previewMode("constructor"), "auto");
  assert.equal(previewMode("light"), "light");
  const coarse = new MotionQuality(true);
  assert.equal(coarse.settings(true).temporal, true);
  for (const hardware of ["standard", "low"]) {
    const q = new MotionQuality(false, 60, "auto", hardware);
    assert.equal(q.stillTier, hardware === "low" ? "light" : "high");
    q.slowStill();
    for (let i = 0; i < 40; i++) q.sample(i * 100, 100);
    assert.equal(q.settings(true).scale, 0.5);
    assert.equal(q.stillTier, hardware === "low" ? "ultraLight" : "high");
    for (let i = 0; i < 120; i++) q.sample(4000 + i * 5, 5);
    assert.equal(q.stillTier, hardware === "low" ? "light" : "high");
  }
});

test("sustained slow motion reduces resolution and recovers one step at a time", () => {
  const quality = new MotionQuality();
  let now = 0;
  function frames(count, duration) {
    for (let i = 0; i < count; i++) {
      quality.sample(now, duration);
      now += duration;
    }
    return quality.settings(true).scale;
  }
  assert.equal(frames(4, 40), 1);
  assert.equal(frames(1, 40), 0.58);
  assert.equal(quality.settings(true).temporal, true);
  assert.equal(frames(8, 40), 0.58);
  assert.equal(frames(4, 60), 0.5);
  assert.equal(frames(29, 8), 0.5);
  assert.equal(frames(1, 8), 0.58);
  assert.equal(frames(30, 8), 0.9);
  assert.equal(quality.stillTier, "high");
});

test("fixed preview modes keep their sample limits and pixel budgets", () => {
  for (const [mode, samples, pixels] of [
    ["high", 64, 5e6],
    ["light", 8, 1.8e6],
    ["ultraLight", 4, 1e6],
  ]) {
    const q = new MotionQuality(true, 60, mode, "low");
    q.slowStill();
    for (let i = 0; i < 50; i++) q.sample(i * 70, 70);
    assert.equal(q.stillTier, mode);
    assert.equal(sampleLimit(mode, false), samples);
    assert.equal(sampleLimit(mode, true), Math.min(64, 2 * samples));
    const size = previewSize(2560, 1440, 2, 1, 8192, "still", mode);
    assert.ok(Math.abs(size.width * size.height - pixels) < 3000);
  }
  assert.equal(previewSize(800, 600, 1, 1, 4096, "still", "light").width, 800);
});

test("ColorMix supersamples height within the texture and pixel budgets", () => {
  assert.equal(wallPrepassHeight(1323, 717, 8192), 2868);
  assert.equal(wallPrepassHeight(800, 3000, 8192), 8192);
  assert.equal(wallPrepassHeight(4000, 2000, 8192), 3500);
  assert.equal(wallPrepassHeight(5000, 4000, 8192), 4000);
});

async function reslicePage(t) {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
    args: ["--enable-unsafe-webgpu", "--use-angle=swiftshader"],
  });
  t.after(() => browser.close());
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const page = await browser.newPage({
    serviceWorkers: "block",
    locale: "en-US",
  });
  page.setDefaultTimeout(12000);
  await page.addInitScript(() => {
    localStorage.setItem("introSeen", "1");
    GPUQueue.prototype.submit = () => {};
    GPUQueue.prototype.onSubmittedWorkDone = async () => {};
  });
  await page.goto(server.resolvedUrls.local[0]);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const reslice = page
    .locator(".caption")
    .getByRole("button", { name: "Reslice" });
  const height = page.getByRole("spinbutton", { name: "Layer height (mm)" });
  const layer = page.getByRole("slider", { name: "Layer", exact: true });
  await page.locator(".caption p").first().waitFor();
  return { page, button, reslice, height, layer };
}

test("single-color Benchy and Twist Vase reslice in place with separate defaults", async (t) => {
  const { page, reslice, height, layer } = await reslicePage(t);
  const picker = page.getByLabel("Demo model");
  const vase = page.getByRole("switch", { name: "Spiral vase" });
  const apply = page
    .getByRole("dialog")
    .getByRole("button", { name: "Reslice" });
  const caption = page.locator(".caption");
  assert.equal(await picker.inputValue(), "benchy");
  assert.equal(await layer.inputValue(), "240");
  await reslice.click();
  assert.equal(await height.inputValue(), "0.20");
  await height.fill("0.25");
  await apply.click();
  await caption.getByText(/0.25 mm layers/).waitFor();
  assert.equal(await layer.inputValue(), "192");
  assert.equal(await picker.inputValue(), "benchy");
  await reslice.click();
  assert.equal(await height.inputValue(), "0.25");
  await page.keyboard.press("Escape");
  await picker.selectOption("twist-vase");
  await caption.getByText(/0.25 mm layers · Spiral vase/).waitFor();
  assert.equal(await layer.inputValue(), "256");
  await reslice.click();
  assert.equal(await vase.getAttribute("aria-checked"), "true");
  await vase.click();
  await height.fill("0.40");
  await apply.click();
  await caption.getByText(/0.40 mm layers/).waitFor();
  assert.equal(await layer.inputValue(), "160");
  assert.equal(await picker.inputValue(), "twist-vase");
  await reslice.click();
  await page.getByRole("dialog").getByRole("button", { name: "Reset" }).click();
  assert.equal(await vase.getAttribute("aria-checked"), "true");
  assert.equal(await height.inputValue(), "0.25");
  await page.keyboard.press("Escape");
  await picker.selectOption("benchy-indx-8t");
  await reslice.waitFor({ state: "hidden" });
  assert.equal(await picker.inputValue(), "benchy-indx-8t");
});

test("file input keeps the original file, filament and layer position until reload", async (t) => {
  const { page, button, reslice, height, layer } = await reslicePage(t);
  // Only the eight side triangles remain. Disabling vase mode must fail.
  const shell = readFileSync("test/cube.stl").subarray(0, 84 + 50 * 8);
  shell.writeUInt32LE(8, 80);
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: "shell.stl", mimeType: "model/stl", buffer: shell });
  const vase = page.getByRole("switch", { name: "Spiral vase" });
  const apply = page
    .getByRole("dialog")
    .getByRole("button", { name: "Reslice" });
  await vase.click();
  await button("Slice").click();
  await button("Back to demo").waitFor();
  const color = page.locator(".hex input[pattern]").first();
  await color.fill("#123456");
  await color.press("Tab");
  await layer.fill("50");
  const canvas = page.locator("canvas[data-zoom]");
  const initialZoom = await canvas.getAttribute("data-zoom");
  await canvas.hover();
  await page.mouse.wheel(0, -120);
  await page.waitForFunction(
    (initial) =>
      document.querySelector("canvas[data-zoom]").dataset.zoom !== initial,
    initialZoom,
  );
  const zoom = await canvas.getAttribute("data-zoom");
  await reslice.click();
  assert.equal(await height.inputValue(), "0.20");
  await height.fill("0.10");
  await page.keyboard.press("Escape");
  await reslice.click();
  assert.equal(await height.inputValue(), "0.20");
  await height.fill("0.10");
  await vase.click();
  await apply.click();
  await page.getByText(/Enable Spiral vase/).waitFor();
  assert.equal(await layer.inputValue(), "50");
  await reslice.click();
  assert.equal(await vase.getAttribute("aria-checked"), "true");
  assert.equal(await height.inputValue(), "0.20");
  await height.fill("0.10");
  await apply.click();
  await page
    .locator(".caption")
    .getByText(/0.10 mm layers/)
    .waitFor();
  assert.equal(await layer.inputValue(), "100");
  assert.equal(await canvas.getAttribute("data-zoom"), zoom);
  assert.equal(await color.inputValue(), "#123456");
  await button("Back to demo").click();
  await button("Return to file").click();
  await reslice.click();
  assert.equal(await height.inputValue(), "0.10");
  await page.keyboard.press("Escape");
  await page.reload();
  await page
    .locator(".caption")
    .getByText(/0.10 mm layers/)
    .waitFor();
  assert.equal(await reslice.count(), 0);
});

test("linked models detect edits and reslice the current file after reload", async (t) => {
  const { page, button, reslice, layer } = await reslicePage(t);
  // The picker is native UI. Use real, serializable handles in the browser's private file system.
  await page.evaluate(
    async (bytes) => {
      const dir = await navigator.storage.getDirectory();
      const handle = await dir.getFileHandle("linked.stl", { create: true });
      const writer = await handle.createWritable();
      await writer.write(new Uint8Array(bytes));
      await writer.close();
      window.showOpenFilePicker = async () => [handle];
    },
    Array.from(readFileSync("test/cube.stl")),
  );
  await button("Open file").click();
  await button("Slice").click();
  await button("Back to demo").waitFor();
  await page.getByText("Saving preview…").waitFor({ state: "hidden" });
  await page.reload();
  await reslice.waitFor();
  assert.equal(await layer.inputValue(), "100");
  await page.evaluate(async () => {
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle("linked.stl");
    const data = new DataView(await (await handle.getFile()).arrayBuffer());
    // Halve the height without changing the file size.
    for (let face = 0; face < 12; face++)
      for (let i = 0; i < 3; i++) {
        const offset = 84 + 50 * face + 12 + i * 12 + 8;
        data.setFloat32(offset, data.getFloat32(offset, true) / 2, true);
      }
    const writer = await handle.createWritable();
    await writer.write(data);
    await writer.close();
    window.dispatchEvent(new Event("focus"));
  });
  const changed = page.getByText("Source file changed.");
  await changed.waitFor();
  await reslice.click();
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Escape");
  await changed.waitFor();
  await reslice.click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Reslice" })
    .click();
  await changed.waitFor({ state: "hidden" });
  assert.equal(await layer.inputValue(), "50");
  await page.evaluate(async () => {
    const dir = await navigator.storage.getDirectory();
    await dir.removeEntry("linked.stl");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page
    .getByText("Source file unavailable. Open the file again.")
    .waitFor();
  assert.equal(await layer.inputValue(), "50");
});

test("a dropped model asks for renewed access only on Reslice", async (t) => {
  const { page, button, reslice, layer } = await reslicePage(t);
  const cdp = await page.context().newCDPSession(page);
  const data = {
    items: [],
    files: [process.cwd() + "/test/cube.stl"],
    dragOperationsMask: 1,
  };
  for (const type of ["dragEnter", "dragOver", "drop"])
    await cdp.send("Input.dispatchDragEvent", { type, x: 200, y: 200, data });
  await button("Slice").click();
  await button("Back to demo").waitFor();
  await page.getByText("Saving preview…").waitFor({ state: "hidden" });
  await page.addInitScript(() => {
    window.requests = 0;
    FileSystemHandle.prototype.queryPermission = async () => "prompt";
    FileSystemHandle.prototype.requestPermission = async () => {
      window.requests++;
      return "denied";
    };
  });
  await page.reload();
  await page.getByText(/Read access required/).waitFor();
  assert.equal(await page.evaluate(() => window.requests), 0);
  await reslice.click();
  await page.waitForFunction(() => window.requests === 1);
  assert.equal(await layer.inputValue(), "100");
  assert.equal(await page.getByRole("dialog").count(), 0);
});

test("WebGPU preview scheduling", async (t) => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
    args: ["--enable-unsafe-webgpu", "--use-angle=swiftshader"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    serviceWorkers: "block",
    viewport: { width: 420, height: 390 },
  });
  await page.addInitScript(() => {
    // Simulate a slow GPU without executing the scene on SwiftShader.
    let elapsed = 0;
    performance.now = () => elapsed;
    const createTexture = GPUDevice.prototype.createTexture;
    let targets = 0;
    window.multisampleCounts = [];
    if (location.hash === "#density") {
      Object.defineProperty(window, "devicePixelRatio", { value: 2 });
      window.attachments = [];
    }
    window.shadowBands = [];
    window.shadowFilters = [];
    const beginPass = GPUCommandEncoder.prototype.beginRenderPass;
    GPUCommandEncoder.prototype.beginRenderPass = function (desc) {
      if (desc.label === "Filter floor shadow")
        window.shadowFilters.push(window.shadowBands.length);
      return beginPass.call(this, desc);
    };
    const configure = GPUCanvasContext.prototype.configure;
    GPUCanvasContext.prototype.configure = function (options) {
      window.configured = true;
      configure.call(this, options);
    };
    if (location.hash === "#settle") {
      const media = window.matchMedia.bind(window);
      window.matchMedia = (query) =>
        media(query === "(pointer: coarse)" ? "all" : query);
      const texture = GPUCanvasContext.prototype.getCurrentTexture;
      window.framesDrawn = [];
      GPUCanvasContext.prototype.getCurrentTexture = function () {
        const target = texture.call(this);
        window.framesDrawn.push([target.width, target.height]);
        return target;
      };
    }
    if (location.hash === "#draft") {
      const begin = GPUCommandEncoder.prototype.beginRenderPass;
      const texture = GPUCanvasContext.prototype.getCurrentTexture;
      window.draftPasses = 0;
      window.presentations = 0;
      GPUCommandEncoder.prototype.beginRenderPass = function (desc) {
        if (desc.depthStencilAttachment?.depthReadOnly) window.draftPasses++;
        return begin.call(this, desc);
      };
      GPUCanvasContext.prototype.getCurrentTexture = function () {
        window.presentations++;
        return texture.call(this);
      };
    }
    const scissor = GPURenderPassEncoder.prototype.setScissorRect;
    GPURenderPassEncoder.prototype.setScissorRect = function (
      x,
      y,
      width,
      height,
    ) {
      if (width === 480)
        window.shadowBands.push([
          x,
          y,
          width,
          height,
          window.multisampleCounts.length,
        ]);
      return scissor.call(this, x, y, width, height);
    };
    GPUDevice.prototype.createTexture = function (descriptor) {
      if (descriptor.sampleCount === 4) {
        targets++;
        window.attachments?.push(descriptor.size);
      }
      return createTexture.call(this, descriptor);
    };
    GPUQueue.prototype.submit = () => window.multisampleCounts.push(targets);
    GPUQueue.prototype.onSubmittedWorkDone = async () => {
      if (location.hash === "#first-frame" && window.configured) {
        window.firstFramePending ??= new Promise((resolve) => {
          window.presentFirst = resolve;
        });
        await window.firstFramePending;
      }
      if (location.hash === "#slow-notifications") {
        elapsed += 100;
        return;
      }
      if (!window.multisampleCounts.length) return;
      if (location.hash === "#draft") {
        elapsed += 20;
        if (window.draftPasses === 1)
          await new Promise((resolve) => (window.resumeDraft = resolve));
        return;
      }
      if (window.pauseStill) {
        window.pauseStill = false;
        await new Promise((resolve) => (window.resumeStill = resolve));
      }
      elapsed +=
        location.hash === "#shadow"
          ? ([0, 5, 20, 60][window.multisampleCounts.length] ?? 4)
          : 1200;
      if (
        location.hash === "#interrupt" &&
        window.multisampleCounts.length === 2
      )
        await new Promise((resolve) => (window.resumeBatch = resolve));
    };
    const { promise, resolve } = Promise.withResolvers();
    Object.defineProperty(GPUDevice.prototype, "lost", { get: () => promise });
    GPUBuffer.prototype.mapAsync = async function () {
      resolve({ reason: "unknown" });
      throw new DOMException(
        "Failed to execute 'mapAsync' on 'GPUBuffer': [Device] is lost.",
        "AbortError",
      );
    };
  });
  const url = server.resolvedUrls.local[0] + "?demo=twist-vase";
  await t.test(
    "Benchy prepares the draft pipelines before the model arrives",
    async (t) => {
      const probe = await browser.newPage({ serviceWorkers: "block" });
      t.after(() => probe.close());
      await probe.addInitScript(() => {
        window.prepared = [];
        const create = GPUDevice.prototype.createRenderPipelineAsync;
        GPUDevice.prototype.createRenderPipelineAsync = function (desc) {
          if (desc.multisample?.count === 1)
            window.prepared.push(desc.fragment.entryPoint);
          return create.call(this, desc);
        };
        GPUQueue.prototype.submit = () => {};
      });
      const gate = Promise.withResolvers();
      await probe.route("**/benchy.3mf", async (route) => {
        await gate.promise;
        await route.continue();
      });
      try {
        await probe.goto(server.resolvedUrls.local[0]);
        await probe.waitForFunction(
          () =>
            ["shade", "floorColor"].every((name) =>
              window.prepared.includes(name),
            ),
          undefined,
          { timeout: 5000 },
        );
      } finally {
        gate.resolve();
      }
    },
  );
  await t.test(
    "PNG readback uses a persistent render attachment for every tile",
    async () => {
      const probe = await browser.newPage({
        serviceWorkers: "block",
        locale: "en-US",
      });
      try {
        await probe.addInitScript(() => {
          GPUQueue.prototype.submit = () => {};
          GPUQueue.prototype.onSubmittedWorkDone = async () => {};
          Object.defineProperty(GPUDevice.prototype, "lost", {
            get: () => new Promise(() => {}),
          });
          const scopes = [];
          GPUDevice.prototype.pushErrorScope = (filter) => scopes.push(filter);
          GPUDevice.prototype.popErrorScope = async () => {
            if (scopes.pop() !== window.failedScope) return null;
            if (window.failOnce) window.failedScope = undefined;
            return new Error("GPU error");
          };
          const copy = GPUCommandEncoder.prototype.copyBufferToBuffer;
          GPUCommandEncoder.prototype.copyBufferToBuffer = function (
            source,
            offset,
            target,
            ...rest
          ) {
            if (source.usage & GPUBufferUsage.QUERY_RESOLVE) {
              target.mapAsync = async () => {};
              target.getMappedRange = () => {
                const data = new Uint8Array(target.size);
                if (!window.backgroundOnly) data[0] = 1;
                return data.buffer;
              };
              return;
            }
            return copy.call(this, source, offset, target, ...rest);
          };
          const textures = new WeakMap();
          const view = GPUTexture.prototype.createView;
          GPUTexture.prototype.createView = function (...args) {
            const result = view.apply(this, args);
            textures.set(result, this);
            return result;
          };
          const canvases = new WeakSet();
          const current = GPUCanvasContext.prototype.getCurrentTexture;
          GPUCanvasContext.prototype.getCurrentTexture = function () {
            const texture = current.call(this);
            canvases.add(texture);
            return texture;
          };
          let target;
          const pass = GPUCommandEncoder.prototype.beginRenderPass;
          GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
            target = textures.get(descriptor.colorAttachments[0]?.view);
            return pass.call(this, descriptor);
          };
          window.copies = [];
          GPUCommandEncoder.prototype.copyTextureToBuffer = function (
            { texture, origin },
            { buffer },
            size,
          ) {
            window.regions?.push({ origin, size, bytes: buffer.size });
            window.copies.push(texture === target && !canvases.has(texture));
            // Skip the GPU wait along with the scene submissions.
            buffer.mapAsync = async () => {
              if (window.copies.length === window.failMap)
                throw new DOMException("Read failed", "OperationError");
            };
            buffer.getMappedRange = () => {
              const data = new Uint8Array(buffer.size);
              // Only the last 4K tile contains the model.
              if (!window.empty && (!window.tiled || window.copies.length >= 4))
                data[3] = 255;
              return data.buffer;
            };
          };
        });
        await probe.goto(url + "&aa=1&aaexport=1");
        const dialog = probe.getByRole("dialog");
        for (const resolution of ["native", "1280x720", "3840x2160"]) {
          await probe.getByRole("button", { name: "Save PNG" }).click();
          await probe.evaluate(
            (tiled) => (window.tiled = tiled),
            resolution === "3840x2160",
          );
          await dialog.getByLabel("Resolution").selectOption(resolution);
          if (resolution === "1280x720")
            await dialog
              .getByRole("switch", { name: "Transparent background" })
              .click();
          const download = probe.waitForEvent("download");
          await dialog.getByRole("button", { name: "Download" }).click();
          await download;
          const copies = await probe.evaluate(() => window.copies.splice(0));
          assert.deepEqual(
            copies,
            Array(resolution === "3840x2160" ? 4 : 1).fill(true),
            resolution,
          );
        }
        // Lose only the bottom-right tile. Its retry must keep both crop offsets.
        await probe.evaluate(() => {
          window.regions = [];
          window.failMap = 4;
        });
        await probe.getByRole("button", { name: "Save PNG" }).click();
        const recovered = probe.waitForEvent("download");
        await dialog.getByRole("button", { name: "Download" }).click();
        await recovered;
        const regions = await probe.evaluate(() => {
          window.failMap = undefined;
          return window.regions.splice(0);
        });
        const {
          origin: [left, top],
          size: [width, height],
        } = regions[3];
        assert.ok(left > 0 && top > 0);
        let row = top;
        for (const { origin, size, bytes } of regions.slice(4)) {
          assert.deepEqual(origin, [left, row]);
          assert.equal(size[0], width);
          assert.ok(bytes <= 1024 * 1024);
          row += size[1];
        }
        assert.equal(row, top + height);
        await probe.evaluate(() => (window.backgroundOnly = true));
        await probe.getByRole("button", { name: "Save PNG" }).click();
        await dialog
          .getByRole("switch", { name: "Transparent background" })
          .click();
        await dialog.getByRole("button", { name: "Download" }).click();
        await dialog.getByText(/PNG is empty/).waitFor();
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await probe.evaluate(() => {
          window.backgroundOnly = false;
          window.empty = true;
        });
        await probe.getByRole("button", { name: "Save PNG" }).click();
        await dialog
          .getByRole("switch", { name: "Transparent background" })
          .click();
        await dialog.getByLabel("Resolution").selectOption("720x1280");
        await dialog.getByRole("button", { name: "Download" }).click();
        assert.match(
          await dialog.getByRole("alert").innerText(),
          /PNG is empty/,
        );
        await probe.evaluate(() => {
          window.empty = false;
          window.tiled = false;
          window.regions = [];
          window.failedScope = "validation";
        });
        await dialog.getByRole("button", { name: "Download" }).click();
        await dialog.getByText(/GPU could not render/).waitFor();
        assert.equal(await probe.evaluate(() => window.regions.length), 2);
        await probe.evaluate(() => {
          window.failOnce = true;
          window.regions = [];
        });
        const retry = probe.waitForEvent("download");
        await dialog.getByRole("button", { name: "Download" }).click();
        await retry;
        assert.ok(await probe.evaluate(() => window.regions.length > 1));
      } finally {
        await probe.close();
      }
    },
  );
  await t.test(
    "a focused silhouette does not sharpen the blurred background beside it",
    async () => {
      const probe = await browser.newPage({ serviceWorkers: "block" });
      await probe.route("http://localhost/", (route) =>
        route.fulfill({ body: "", contentType: "text/html" }),
      );
      await probe.goto("http://localhost/");
      const shader = ["scene", "print", "normals", "layers", "defocus"]
        .map((name) => readFileSync("src/" + name + ".wgsl", "utf8"))
        .join("\n")
        .replace("COLUMN_WIDTH", "1u");
      const result = await probe.evaluate(
        async ({ shader, floats }) => {
          const device = await (
            await navigator.gpu.requestAdapter()
          ).requestDevice();
          // A white stripe runs behind a sharp red wall at x=32. Compare the
          // reach of its blur four pixels from the wall and in open background.
          const module = device.createShaderModule({
            code:
              shader +
              `
        @group(0) @binding(9) var<storage,read_write> samples:array<vec4f>;
        @compute @workgroup_size(1) fn probe(@builtin(global_invocation_id) id:vec3u){
          let x=array<f32,3>(10.,28.,32.);
          samples[id.x]=gatherFocus(vec2f(x[id.x]+.5,27.5));
        }`,
          });
          const pipeline = await device.createComputePipelineAsync({
            layout: "auto",
            compute: { module, entryPoint: "probe" },
          });
          function texture(format, data) {
            const texture = device.createTexture({
              size: [64, 64],
              format,
              usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
            });
            device.queue.writeTexture(
              { texture },
              data,
              { bytesPerRow: data.byteLength / 64 },
              [64, 64],
            );
            return texture.createView();
          }
          const color = new Uint32Array(4096);
          const radii = new Float16Array(4096);
          for (let i = 0; i < 4096; i++) {
            const wall = i % 64 >= 32;
            color[i] = wall ? 0xff0000ff : i >= 2048 ? 0xffffffff : 0xff000000;
            radii[i] = wall ? 0 : -16;
          }
          const scene = device.createBuffer({
            size: floats * 4,
            usage: GPUBufferUsage.UNIFORM,
          });
          const output = device.createBuffer({
            size: 48,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
          });
          const read = device.createBuffer({
            size: 48,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          });
          const cmd = device.createCommandEncoder();
          const pass = cmd.beginComputePass();
          pass.setPipeline(pipeline);
          pass.setBindGroup(
            0,
            device.createBindGroup({
              layout: pipeline.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: scene } },
                { binding: 1, resource: texture("rgba8unorm", color) },
                {
                  binding: 4,
                  resource: device.createSampler({
                    minFilter: "linear",
                    magFilter: "linear",
                  }),
                },
                { binding: 7, resource: texture("r16float", radii) },
                { binding: 9, resource: { buffer: output } },
              ],
            }),
          );
          pass.dispatchWorkgroups(3);
          pass.end();
          cmd.copyBufferToBuffer(output, 0, read, 0, 48);
          device.queue.submit([cmd.finish()]);
          await read.mapAsync(GPUMapMode.READ);
          const values = Array.from(new Float32Array(read.getMappedRange()));
          device.destroy();
          return values;
        },
        { shader, floats: layouts.Scene.floats },
      );
      await probe.close();
      assert.ok(result[1] > 0.15);
      assert.ok(Math.abs(result[1] - result[5]) < 0.1, JSON.stringify(result));
      assert.ok(Math.abs(result[4] - result[5]) < 0.01);
      assert.deepEqual(result.slice(8), [1, 0, 0, 1]);
    },
  );
  await t.test(
    "depth of field reuses the initial depth and keeps camera axes fixed",
    async () => {
      const probe = await browser.newPage({ serviceWorkers: "block" });
      await probe.addInitScript(({ floats, eye }) => {
        const stages = new WeakMap();
        const create = GPUDevice.prototype.createRenderPipeline;
        const set = GPURenderPassEncoder.prototype.setPipeline;
        const write = GPUQueue.prototype.writeBuffer;
        window.axes = [];
        window.focusPasses = [];
        const compute = GPUComputePassEncoder.prototype.setPipeline;
        GPUComputePassEncoder.prototype.setPipeline = function (pipeline) {
          if (pipeline.label === "nearestFocus")
            window.focusPasses.push(pipeline.label);
          return compute.call(this, pipeline);
        };
        GPUDevice.prototype.createRenderPipeline = function (desc) {
          const pipeline = create.call(this, desc);
          stages.set(pipeline, desc.fragment?.entryPoint);
          return pipeline;
        };
        GPURenderPassEncoder.prototype.setPipeline = function (pipeline) {
          const name = stages.get(pipeline);
          if (
            name === "focusRadius" ||
            name === "resolveFocus" ||
            name === "combineFocus"
          )
            window.focusPasses.push(name);
          return set.call(this, pipeline);
        };
        GPUQueue.prototype.writeBuffer = function (
          buffer,
          offset,
          data,
          ...args
        ) {
          if (data instanceof Float32Array && data.length === floats)
            window.axes.push(Array.from(data.slice(0, eye + 3)));
          return write.call(this, buffer, offset, data, ...args);
        };
        GPUQueue.prototype.submit = () => {};
        GPUQueue.prototype.onSubmittedWorkDone = async () => {};
      }, layouts.Scene);
      await probe.goto(url + "&aa=4&dof=2.6");
      await probe.waitForFunction(() => window.focusPasses.length >= 10);
      const { axes, passes } = await probe.evaluate(() => ({
        axes: window.axes,
        passes: window.focusPasses,
      }));
      assert.deepEqual(passes, [
        "nearestFocus",
        "focusRadius",
        ...Array(4).fill(["resolveFocus", "combineFocus"]).flat(),
      ]);
      assert.equal(axes.length, 4);
      for (const axis of axes) assert.deepEqual(axis, axes[0]);
      await probe.close();
    },
  );
  await t.test(
    "video depth of field follows the scene and resets after a single export",
    async () => {
      const probe = await browser.newPage({ serviceWorkers: "block" });
      await probe.addInitScript(() => {
        GPUQueue.prototype.submit = () => {};
        GPUQueue.prototype.onSubmittedWorkDone = async () => {};
      });
      await probe.goto(url + "&aa=1&dof=1.2");
      const video = probe.getByRole("button", {
        name: "Export video",
        exact: true,
      });
      const dialog = probe.getByRole("dialog");
      const effect = dialog.getByRole("switch", { name: "Depth of field" });
      const layers = dialog.getByRole("switch", { name: "Timelapse" });
      const rotation = dialog.getByRole("switch", { name: "Turntable" });
      await video.click();
      assert.equal(await effect.getAttribute("aria-checked"), "true");
      await layers.click();
      assert.equal(await effect.getAttribute("aria-checked"), "true");
      assert.match(await dialog.innerText(), /Focus follows the layer/);
      await rotation.click();
      assert.equal(await effect.getAttribute("aria-checked"), "true");
      await effect.click();
      assert.doesNotMatch(await dialog.innerText(), /Focus follows the layer/);
      await rotation.click();
      assert.equal(await effect.getAttribute("aria-checked"), "false");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await video.click();
      assert.equal(await effect.getAttribute("aria-checked"), "true");
      await layers.click();
      assert.doesNotMatch(await dialog.innerText(), /Focus follows the layer/);
      assert.equal(await effect.getAttribute("aria-checked"), "true");
      await effect.click();
      assert.equal(await effect.getAttribute("aria-checked"), "false");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await video.click();
      assert.equal(await effect.getAttribute("aria-checked"), "true");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await probe.getByRole("button", { name: "Scene", exact: true }).click();
      await probe.getByRole("switch", { name: "Depth of field" }).click();
      await video.click();
      await dialog.waitFor();
      assert.equal(await effect.count(), 0);
      await probe.close();
    },
  );
  await t.test(
    "strand tilt defaults to one and accepts bounded overrides",
    async () => {
      const probe = await browser.newPage({ serviceWorkers: "block" });
      await probe.addInitScript(() => {
        for (const key of [
          "createRenderPipeline",
          "createRenderPipelineAsync",
        ]) {
          const create = GPUDevice.prototype[key];
          GPUDevice.prototype[key] = function (descriptor) {
            if (descriptor.fragment?.entryPoint === "shade")
              window.tilt = descriptor.fragment.constants.strandTilt;
            return create.call(this, descriptor);
          };
        }
        GPUQueue.prototype.submit = () => {};
      });
      for (const [query, expected] of [
        ["", 1],
        ["&strand_tilt=0", 0],
        ["&strand_tilt=1.5", 1.5],
        ["&strand_tilt=8", 4],
      ]) {
        await probe.goto(url + "&aa=1" + query);
        await probe.waitForFunction(() => window.tilt !== undefined);
        assert.equal(await probe.evaluate(() => window.tilt), expected);
      }
      await probe.close();
    },
  );
  await page.addInitScript(() => {
    const copy = GPUCommandEncoder.prototype.copyTextureToTexture;
    window.tiles = [];
    GPUCommandEncoder.prototype.copyTextureToTexture = function (
      src,
      dst,
      size,
    ) {
      if (dst.origin && dst.texture.format === "rgba16float")
        window.tiles.push([...dst.origin, ...size]);
      return copy.call(this, src, dst, size);
    };
  });
  await t.test(
    "translucent shadows filter once after the last clipped row",
    async () => {
      await page.goto(url + "&shadowRows=128&shadeBatches=0&aa=1#interrupt");
      await page.waitForFunction(() => !!window.resumeBatch);
      assert.deepEqual(await page.evaluate(() => window.shadowBands), [
        [0, 0, 480, 128, 1],
      ]);
      const result = await page.evaluate(async () => {
        window.resumeBatch();
        await new Promise(requestAnimationFrame);
        return { bands: window.shadowBands, targets: window.multisampleCounts };
      });
      assert.deepEqual(result.bands, [
        [0, 0, 480, 128, 1],
        [0, 128, 480, 128, 2],
        [0, 256, 480, 128, 3],
        [0, 384, 480, 96, 4],
      ]);
      assert.deepEqual(result.targets, [0, 0, 0, 0, 0, 2]);
      assert.deepEqual(
        await page.evaluate(() => window.shadowFilters),
        Array(8).fill(4),
      );
    },
  );
  await t.test(
    "opaque shadows build their mip chain after the last clipped row",
    async () => {
      await page.goto(
        server.resolvedUrls.local[0] +
          "?demo=benchy&shadowRows=128&shadeBatches=0&aa=1#interrupt",
      );
      await page.waitForFunction(() => !!window.resumeBatch);
      await page.evaluate(() => window.resumeBatch());
      await page.waitForFunction(() => window.shadowBands.length === 4);
      assert.deepEqual(
        await page.evaluate(() => window.shadowFilters),
        Array(8).fill(4),
      );
    },
  );
  await t.test(
    "slow idle queue notifications do not multiply waits per preview sample",
    async () => {
      await page.goto(url + "&aa=4#slow-notifications");
      await page.waitForFunction(() => window.multisampleCounts.length >= 4);
      const result = await page.evaluate(() => ({
        configured: window.configured,
        submissions: window.multisampleCounts,
      }));
      assert.equal(result.configured, true);
      // Four full frames and one copy of the final HDR average.
      assert.deepEqual(result.submissions, [2, 2, 2, 2, 2]);
    },
  );
  await t.test(
    "adaptive shadows sample all six bands and use each row exactly once",
    async () => {
      await page.goto(url + "&aa=1#shadow");
      await page.waitForFunction(() => window.multisampleCounts.includes(2));
      const bands = await page.evaluate(() => window.shadowBands);
      assert.deepEqual(
        bands.slice(0, 6).map((b) => b[1]),
        [0, 80, 160, 240, 320, 400],
      );
      const coverage = Array(480).fill(0);
      for (const [x, y, width, height, submission] of bands) {
        assert.equal(x, 0);
        assert.equal(width, 480);
        assert.equal(height, [0, 8, 15, 10, 47][submission]);
        for (let i = y; i < y + height; i++) coverage[i]++;
      }
      assert.deepEqual(coverage, Array(480).fill(1));
    },
  );
  await t.test(
    "loading waits for the first visible frame even at one sample",
    async () => {
      await page.goto(url + "&aa=1&shadowRows=0#first-frame");
      await page.waitForFunction(() => !!window.presentFirst);
      const spinner = page.locator(".status .lucide-loader-circle");
      assert.ok(await spinner.isVisible());
      assert.equal(
        await page.locator(".status").innerText(),
        "Drawing preview…",
      );
      const save = page.getByRole("button", { name: "Save PNG" });
      assert.ok(await save.isDisabled());
      await page.evaluate(() => window.presentFirst());
      await spinner.waitFor({ state: "detached" });
      assert.ok(await save.isEnabled());
    },
  );
  await t.test(
    "camera input cancels a partial draft before the first presentation",
    async () => {
      await page.goto(url + "#draft");
      await page.waitForFunction(() => !!window.resumeDraft);
      assert.equal(await page.evaluate(() => !!window.configured), false);
      await page.mouse.move(100, 120);
      await page.mouse.down();
      const state = await page.evaluate(async () => {
        window.resumeDraft();
        await new Promise(requestAnimationFrame);
        return [window.draftPasses, window.presentations];
      });
      await page.mouse.up();
      assert.deepEqual(state, [1, 0]);
    },
  );
  await t.test(
    "the motion frame stays visible until the full-size frame is ready",
    async () => {
      await page.goto(url + "&aa=2&shadowRows=0#settle");
      await page.waitForFunction(() => window.framesDrawn.length === 2);
      await page.mouse.move(100, 120);
      await page.mouse.down();
      await page.mouse.move(130, 120);
      await page.waitForFunction(() => window.framesDrawn.length === 3);
      await page.evaluate(() => (window.pauseStill = true));
      await page.mouse.up();
      await page.waitForFunction(() => !!window.resumeStill);
      const { full, motion, pending } = await page.evaluate(() => {
        const { width, height } = document.querySelector("canvas");
        const [full, , motion] = window.framesDrawn;
        window.resumeStill();
        return { full, motion, pending: [width, height] };
      });
      assert.ok(motion[0] < full[0]);
      assert.deepEqual(pending, motion);
      await page.waitForFunction(() => window.framesDrawn.length >= 4);
      assert.deepEqual(await page.evaluate(() => window.framesDrawn[3]), full);
    },
  );
  await t.test("camera input stops an unfinished shadow bake", async () => {
    await page.goto(url + "&shadowRows=120#interrupt");
    await page.waitForFunction(() => !!window.resumeBatch);
    await page.mouse.move(100, 120);
    await page.mouse.down();
    const bands = await page.evaluate(async () => {
      window.resumeBatch();
      await new Promise(requestAnimationFrame);
      return window.shadowBands;
    });
    await page.mouse.up();
    assert.deepEqual(bands, [[0, 0, 480, 120, 1]]);
    await page.waitForFunction(() => window.shadowBands.length > 1);
    assert.equal(await page.evaluate(() => window.shadowBands[1][1]), 0);
  });
  await t.test(
    "MSAA tiles reuse two attachments and cover the clipped edges",
    async () => {
      await page.goto(url + "&shadowRows=0&msaaTile=256&aa=1");
      await page.waitForFunction(() => window.tiles.length > 0);
      const { width, height, tiles, targets } = await page.evaluate(() => {
        const { width, height } = document.querySelector("canvas");
        return {
          width,
          height,
          tiles: window.tiles,
          targets: window.multisampleCounts[0],
        };
      });
      const expected = [];
      for (let y = 0; y < height; y += 256)
        for (let x = 0; x < width; x += 256)
          expected.push([
            x,
            y,
            Math.min(width - x, 256),
            Math.min(height - y, 256),
          ]);
      assert.ok(expected.length > 1);
      assert.deepEqual(tiles, expected);
      assert.equal(targets, 2);
    },
  );
  await t.test(
    "each tile waits for completion before the next submission",
    async () => {
      await page.goto(
        url + "&shadowRows=0&msaaTile=256&aa=1&msaaSubmit=tile#interrupt",
      );
      await page.waitForFunction(() => !!window.resumeBatch);
      const counts = await page.evaluate(async () => {
        const before = window.tiles.length;
        window.resumeBatch();
        await new Promise(requestAnimationFrame);
        const { width, height } = document.querySelector("canvas");
        return [
          before,
          window.tiles.length,
          window.multisampleCounts.length,
          Math.ceil(width / 256) * Math.ceil(height / 256),
        ];
      });
      const [before, tiles, submissions, expected] = counts;
      assert.equal(before, 1);
      assert.equal(tiles, expected);
      assert.equal(submissions, expected + 1);
    },
  );
  await t.test(
    "camera input cancels a partially assembled MSAA sample",
    async () => {
      await page.goto(
        url +
          "&shadowRows=0&msaaTile=256&aa=1&msaaSubmit=tile&run=cancel#interrupt",
      );
      await page.waitForFunction(() => !!window.resumeBatch);
      assert.equal(await page.evaluate(() => window.tiles.length), 1);
      await page.mouse.move(100, 120);
      await page.mouse.down();
      const tiles = await page.evaluate(async () => {
        window.resumeBatch();
        await new Promise(requestAnimationFrame);
        return window.tiles.length;
      });
      await page.mouse.up();
      assert.equal(tiles, 1);
    },
  );
  await t.test("camera input cancels the remaining batches", async () => {
    await page.goto(url + "&shadowRows=0#interrupt");
    await page.waitForFunction(() => !!window.resumeBatch);
    await page.mouse.move(100, 120);
    await page.mouse.down();
    const submissions = await page.evaluate(async () => {
      window.resumeBatch();
      await new Promise(requestAnimationFrame);
      return window.multisampleCounts;
    });
    assert.deepEqual(submissions, [0, 2]);
    await page.mouse.up();
  });
  await t.test(
    "preview quality changes the live canvas and survives reload",
    async () => {
      await page.goto(url + "&aa=1&shadowRows=0");
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const picker = page.getByLabel("Preview quality");
      await picker.selectOption("high");
      await page.waitForFunction(() => {
        const c = document.querySelector("canvas");
        return c.width === Math.round(c.clientWidth * 1.5);
      });
      await picker.selectOption("light");
      await page.waitForFunction(() => {
        const c = document.querySelector("canvas");
        return c.width === c.clientWidth;
      });
      await page.reload();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      assert.equal(await picker.inputValue(), "light");
      await picker.selectOption("auto");
      await page.keyboard.press("Escape");
    },
  );
  await t.test(
    "high quality leaves one MSAA pair ready for a drag on dense displays",
    async () => {
      // SwiftShader can start in lightweight mode. Select the MSAA path explicitly.
      await page.evaluate(() => localStorage.setItem("previewQuality", "high"));
      await page.setViewportSize({ width: 1264, height: 1328 });
      await page.goto(url + "&shadowRows=0&aa=2#density");
      await page.evaluate(() => localStorage.removeItem("previewQuality"));
      await page.waitForFunction(() => window.attachments.length >= 4);
      const dimensions = () =>
        page.evaluate(() => {
          const { width, height } = document.querySelector("canvas");
          return [width, height];
        });
      const still = await dimensions();
      await page.mouse.move(450, 420);
      await page.mouse.down();
      await page.mouse.move(470, 420);
      await page.waitForFunction(
        (w) => document.querySelector("canvas").width < w,
        still[0],
      );
      const motion = await dimensions();
      assert.deepEqual(await page.evaluate(() => window.attachments), [
        still,
        still,
        motion,
        motion,
      ]);
      await page.mouse.up();
      await page.waitForFunction(
        (w) => document.querySelector("canvas").width === w,
        still[0],
      );
      await page.setViewportSize({ width: 420, height: 390 });
    },
  );
  await t.test(
    "deferred MSAA reaches comparison after one second and preserves device loss",
    async () => {
      await page.goto(url + "&shadowRows=0&run=loss");
      const alert = page.locator(".failure");
      await alert.waitFor();
      assert.match(await alert.innerText(), /The graphics device disconnected/);
      const counts = await page.evaluate(() => window.multisampleCounts);
      assert.deepEqual(counts.slice(0, 2), [0, 2]);
      assert.ok(counts.length > 4 * 8);
    },
  );
});

test("still refinement detects local changes and compares successive averages", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
    args: ["--enable-unsafe-webgpu", "--use-angle=swiftshader"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("http://localhost/", (route) =>
    route.fulfill({ body: "", contentType: "text/html" }),
  );
  await page.goto("http://localhost/");
  await page.addScriptTag({ content: checkpoints.toString() });
  const decisions = await page.evaluate(
    async (code) => {
      const device = await (
        await navigator.gpu.requestAdapter()
      ).requestDevice();
      const pipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: {
          module: device.createShaderModule({ code }),
          entryPoint: "compare",
        },
      });
      const width = 271,
        height = 261;
      const frame = device.createTexture({
        size: [width, height],
        format: "rgba8unorm",
        usage:
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.TEXTURE_BINDING,
      });
      const check = window.checkpoints(device, pipeline, frame);
      async function patch(count, delta, save = false) {
        const pixels = new Uint8Array(width * height * 4);
        for (let i = 0; i < count; i++) {
          const index = (192 + Math.floor(i / 16)) * width + 128 + (i % 16);
          pixels[index * 4 + 2] = delta;
        }
        device.queue.writeTexture(
          { texture: frame },
          pixels,
          { bytesPerRow: width * 4 },
          [width, height],
        );
        return check.needsMore(frame, save);
      }
      const result = [
        await patch(1, 255),
        await patch(256, 3),
        await patch(223, 5),
        await patch(224, 5),
        await patch(51, 9),
        await patch(52, 9, true),
        await patch(52, 10),
      ];
      check.destroy();
      device.destroy();
      return result;
    },
    readFileSync("src/convergence.wgsl", "utf8"),
  );
  assert.deepEqual(decisions, [false, false, false, true, false, true, false]);
});

test("Material optics account for layer thickness, wall resolution and scattering", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
    args: ["--enable-unsafe-webgpu", "--use-angle=swiftshader"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("http://localhost/", (route) =>
    route.fulfill({ body: "", contentType: "text/html" }),
  );
  await page.goto("http://localhost/");
  const print = readFileSync("src/print.wgsl", "utf8");
  const normals = readFileSync("src/normals.wgsl", "utf8");
  const code =
    readFileSync("src/scene.wgsl", "utf8") +
    readFileSync("src/layers.wgsl", "utf8").replace("COLUMN_WIDTH", "1u") +
    `
    var<private> s:Scene;
    @group(1) @binding(0) var surface:texture_depth_2d;
    fn prepass(p:vec2i)->vec2i{return p;}
    fn normalAt(p:vec2i)->vec3f{return vec3f(0,0,1);}
    ${normals.slice(normals.indexOf("fn depthSlope("), normals.indexOf("fn shellNormal("))}
    @group(1) @binding(3) var density:texture_3d<f32>;
    @group(1) @binding(4) var volumeSampler:sampler;
    ${print.slice(print.indexOf("fn volumeInterval("), print.indexOf("fn coneVisibility("))}
    ${print.slice(print.indexOf("fn opaqueFloorVisibility("), print.indexOf("@fragment fn floorLight("))}
    @group(0) @binding(0) var<storage,read_write> result:array<f32>;
    @compute @workgroup_size(1) fn check(){
      // On a flat row, only complete two-step probes contribute weight.
      s.size=vec4f(5,1,0,0);
      s.eye.w=1.;
      for(var x=0;x<5;x++){
        let fit=depthSlope(vec2i(x,0),vec2i(1,0),.5,1.,1.,vec2f(1,0));
        result[47+x]=fit.y/10000.;
      }
      s.columnStep=.001;
      s.columnExtent=1.;
      s.eye.z=1.;
      // Pure scattering white over opaque black gives R = S*d / (1 + S*d).
      s.media[0]=Medium(vec3f(0),.5,vec3f(10),10.);
      s.materials[0].tint=vec4f(1);
      result[0]=roofColor(vec2f(0),.3,.1,0.,0u,vec4f(1)).r;
      result[1]=roofColor(vec2f(0),.4,.2,0.,0u,vec4f(1)).r;
      result[2]=roofColor(vec2f(0),.3,.1,0.,1u,vec4f(0)).r;
      // At 0.8 radii the chord is 60% of the central thickness.
      result[5]=roofColor(vec2f(0),.3,.1,.8,0u,vec4f(1)).r;
      // The buried absorber has half-return thickness 0.1 mm.
      s.media[1]=Medium(vec3f(3.465736),.5,vec3f(0),0.);
      result[3]=roofColor(vec2f(0),.3,.1,0.,0u,vec4f(1)).r;
      s.media[1].blendTransmission=0.;
      s.materials[1].tint=vec4f(1);
      result[4]=roofColor(vec2f(0),.3,.1,0.,0u,vec4f(1)).r;
      // K=1 and S=4 give 50% bulk reflection. A resolved wall adds
      // the return from the exposed road, unless that road is opaque.
      let dim=vec2f(.45,.1);
      let k=vec3f(1);
      let scatter=vec3f(4);
      result[6]=wallColor(0u,dim,vec3f(1),k,scatter,0.).r;
      result[7]=wallColor(0u,dim,vec3f(1),k,scatter,1.).r;
      result[8]=wallColor(1u,dim,vec3f(0),k,scatter,1.).r;
      // Desktop uses the bulk return below pixel resolution and keeps
      // the exposed opaque black road independent of its neighbors.
      s.materials[0].finish.w=8.;
      s.materials[1].finish.w=8.;
      result[9]=wallColor(0u,dim,vec3f(1),k,scatter,0.).r;
      result[10]=wallColor(1u,dim,vec3f(0),k,scatter,0.).r;
      // At 50% transmission, reflection is capped at 50%. A weaker
      // return is added once without another transmission multiplier.
      let white=vec3f(1);
      result[11]=wallLight(true,s.media[0],.1,white,white,white).r;
      result[12]=wallLight(true,s.media[0],.1,vec3f(.2),white,white).r;
      // Scan from M down through K,C and then up through C. Seeing
      // C twice does not repeat M or K. Tool numbers are arbitrary.
      var seen=1u<<15u;
      wallTransition(&seen,31u,true);
      wallTransition(&seen,7u,true);
      result[13]=f32(wallTransition(&seen,7u,true));
      result[14]=f32(wallTransition(&seen,31u,true));
      result[15]=f32(wallTransition(&seen,15u,true));
      // At an isolated boundary, the original slab returns half the light.
      result[16]=wallLight(false,s.media[0],.1,vec3f(.2),white,white).r;
      // With no absorption both paths conserve uniform illumination.
      result[17]=volumeLight(s.media[0],.1,.3,.25,white,white).r;
      // Against black, the narrow path reflects half. The wide path loses
      // its forward share of the transmitted quarter to the background.
      result[18]=volumeLight(s.media[0],.1,.3,.25,white,vec3f(0)).r;
      let face=vec3f(0,0,1);
      let ray=vec3f(.8,0,-.6);
      let entry=crossPlastic(ray,face,false);
      let exit=crossPlastic(entry.xyz,face,true);
      let reflected=crossPlastic(ray,face,true);
      result[19]=entry.x;
      result[20]=exit.x;
      result[21]=exit.w;
      result[22]=reflected.z;
      result[23]=reflected.w;
      result[24]=f32(wallOffset(1.,2.4,4.,0.,true));
      result[25]=f32(wallOffset(-2.,5.6,4.,0.,true));
      result[26]=f32(wallOffset(1.,2.4,4.,0.,false));
      // A half-filled volume halves visibility once per positive interval.
      // Exit after one, two, three or four steps, including a partial last step.
      s.center=vec4f(0,0,0,1);
      s.size.w=8.;
      for(var i=0;i<4;i++){
        let path=conePath(vec3f(3.5-f32(i),0,0),vec3f(1,0,0),.32);
        result[27+2*i]=path.x;
        result[28+2*i]=path.y;
      }
      // Two steps cover 0.235 mm. Adding the clipped second interval back
      // can round below the exit and incorrectly halve visibility again.
      s.center.w=.124;
      s.size.w=4.;
      result[52]=conePath(vec3f(.013,0,0),vec3f(1,0,0),.32).x;
      s.center.w=1.;
      s.size.w=8.;
      // Half density for zero, partial, full and multiple floor steps.
      // The remaining reads in a batch must add no mass beyond the box.
      for(var i=0;i<4;i++){
        let lengthInCells=array(0.,.5,.75,1.25)[i];
        result[43+i]=opaqueFloorVisibility(vec3f(4.-lengthInCells,0,0),vec3f(1,0,0));
      }
      // Cross a half-cell in one step at t=2.25. Level zero is half full
      // and level one is full. Check both plateaus and the transition.
      s.size.w=.5;
      for(var i=0;i<4;i++){
        let lod=.125+.25*f32(i);
        let path=conePath(vec3f(-2.25,0,0),vec3f(1,0,0),exp2(lod)/2.25);
        result[35+2*i]=path.x;
        result[36+2*i]=path.y/.5; // Mean density along the transmitting path.
      }
    }`;
  const samples = await page.evaluate(async (code) => {
    const device = await (await navigator.gpu.requestAdapter()).requestDevice();
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code }),
        entryPoint: "check",
      },
    });
    const bytes = 53 * Float32Array.BYTES_PER_ELEMENT;
    const output = device.createBuffer({
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readback = device.createBuffer({
      size: bytes,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const column = device.createBuffer({
      size: 48,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    // Black at 0.2 mm, white at 0.1 mm.
    device.queue.writeBuffer(
      column,
      0,
      new Uint32Array([(201 << 14) | (50 << 5) | 1, (101 << 14) | (50 << 5)]),
    );
    const density = device.createTexture({
      dimension: "3d",
      size: [2, 2, 2],
      mipLevelCount: 2,
      format: "r16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: density },
      new Uint16Array(8).fill(0x3800),
      { bytesPerRow: 4, rowsPerImage: 2 },
      [2, 2, 2],
    );
    device.queue.writeTexture(
      { texture: density, mipLevel: 1 },
      new Uint16Array([0x3c00]),
      {},
      [1, 1, 1],
    );
    const cmd = device.createCommandEncoder();
    const surface = device.createTexture({
      size: [5, 1],
      format: "depth32float",
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    cmd
      .beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: surface.createView(),
          depthClearValue: 0.5,
          depthLoadOp: "clear",
          depthStoreOp: "store",
        },
      })
      .end();
    const pass = cmd.beginComputePass();
    pass.setPipeline(pipeline);
    const groups = [
      [{ binding: 0, resource: { buffer: output } }],
      [
        { binding: 0, resource: surface.createView() },
        { binding: 3, resource: density.createView() },
        {
          binding: 4,
          resource: device.createSampler({ mipmapFilter: "linear" }),
        },
        { binding: 9, resource: { buffer: column } },
      ],
    ];
    for (const [group, entries] of groups.entries()) {
      pass.setBindGroup(
        group,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(group),
          entries,
        }),
      );
    }
    pass.dispatchWorkgroups(1);
    pass.end();
    cmd.copyBufferToBuffer(output, 0, readback, 0, bytes);
    device.queue.submit([cmd.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    return [...new Float32Array(readback.getMappedRange())];
  }, code);
  const direct = Math.exp(-1);
  const wide = 1 - 0.25 * Math.exp(-0.7);
  assert.deepEqual(
    samples.map((x) => Math.round(x * 1000)),
    [
      500,
      667,
      0,
      Math.round(1000 / (2 - 0.5 ** (Math.PI / 4))),
      1000,
      375,
      500,
      714,
      0,
      500,
      0,
      1000,
      700,
      0,
      1000,
      1000,
      1000,
      1000,
      Math.round(1000 * (0.5 * direct + (1 - direct) * wide)),
      Math.round(800 / 1.55),
      800,
      1000,
      600,
      0,
      4000,
      -12000,
      2000,
      ...[1, 2, 3, 4].flatMap((n) => [
        Math.round(1000 * 0.5 ** n),
        500 * (n - 0.5),
      ]),
      ...[500, 625, 875, 1000].flatMap((fill) => [1000 - fill, fill]),
      1000,
      500,
      156,
      0,
      ...[1, 1, 2, 1, 1].map((sides) => 1000 * sides),
      250,
    ],
  );
});

test("density bounds keep padding on thin axes and reserve ColorMix storage", () => {
  const low = [-10, 0, 2],
    high = [70, 41.1, 3];
  const flat = densityLayout(low, high, false, 0);
  assert.deepEqual(flat.cells, [165, 88, 7]);
  assert.equal(flat.pitch, 0.5);
  assert.equal(flat.words, 2 * 165 * 88 * 7);
  assert.equal(densityLayout(low, high, false, 768).words, 768 ** 2 * 12);
  assert.deepEqual(densityLayout(low, high, true, 0).cells, [160, 160, 160]);
});

test("single-tool volumes omit slot tags and only allocate dye for filtered transmission", () => {
  const low = [0, 0, 0],
    high = [40, 40, 40];
  const slab = densityLayout(low, high, true, 0, {
    singleTool: true,
    singleMedium: true,
  });
  assert.equal(slab.words, 160 ** 3);
  assert.equal(slab.needsDye, false);
  const blended = densityLayout(low, high, true, 0, { singleTool: true });
  assert.equal(blended.words, slab.words);
  assert.equal(blended.needsDye, true);
  const mixed = densityLayout(low, high, true, 768);
  assert.equal(mixed.words, 2 * slab.words);
  assert.equal(mixed.needsDye, true);
  const opaque = densityLayout(low, high, false, 0, { singleTool: true });
  assert.equal(opaque.words, 165 ** 3);
  assert.equal(opaque.needsDye, false);
});
