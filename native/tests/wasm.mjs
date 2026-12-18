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
