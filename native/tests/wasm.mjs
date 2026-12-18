import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { openBgcode } from "@chestnutlabs/gcode-bgcode";
import { parse } from "../../src/path.ts";
import { colorMix, colorMixMedium } from "../../src/material.ts";

const binary = readFileSync(
  new URL(
    "../target/wasm32-unknown-unknown/release/fdm_preview.wasm",
    import.meta.url,
  ),
);
const {
  instance: { exports: core },
} = await WebAssembly.instantiate(binary);
test("WASM matches web paths for the eight-tool Benchy", async () => {
  const { gcode } = await openBgcode(
    readFileSync(
      new URL("../../public/benchy-indx-8t.bgcode", import.meta.url),
    ),
  );
  const m = parse(gcode);
  const p = core.input(gcode.length);
  new Uint8Array(core.memory.buffer, p, gcode.length).set(gcode);
  const length = core.parse();
  const meta = JSON.parse(
    new TextDecoder().decode(
      new Uint8Array(core.memory.buffer, core.metadata(), length),
    ),
  );
  assert.deepEqual(meta.layers, m.layers);
  assert.deepEqual(meta.tools, m.tools);
  const data = new Float32Array(
    core.memory.buffer,
    core.segments(),
    meta.layers.at(-1) * 15,
  );
  let i = 0;
  for (const chunk of m.chunks)
    for (const value of chunk) {
      if (!(Math.abs(data[i] - value) < 1e-5))
        assert.fail("segment mismatch at field " + i);
      i++;
    }
  assert.equal(i, data.length);
});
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

function slice(request) {
  const bytes = new TextEncoder().encode(JSON.stringify(request));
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
