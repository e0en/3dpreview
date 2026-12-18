// Exercise the worker's actual binary interface without a browser or Vite.
import { zipSync, strToU8 } from "fflate";
import { readFileSync } from "node:fs";
import { parseStream, slicer, renderCore } from "../../src/bridge.ts";
import { begin, finish } from "../../src/batch.ts";
import { Palette } from "../../src/palette.ts";

export const binary = new WebAssembly.Module(
  readFileSync(
    new URL(
      "../target/wasm32-unknown-unknown/release/fdm_preview.wasm",
      import.meta.url,
    ),
  ),
);
export function parse(
  input,
  palette = new Palette(),
  report,
  sourceBytes = 0,
  binaryName,
) {
  if (input instanceof Uint8Array)
    return parseStream(
      binary,
      input,
      binaryName ?? "file.gcode",
      undefined,
      report,
      sourceBytes,
    ).model;
  const core = slicer(binary);
  begin(
    core,
    input.map(({ tool }) => ({ tool })),
    0,
    palette,
  );
  let index = -1,
    top;
  for (const [volume, path] of input.entries()) {
    const { z, height, width, closed, points } = path;
    if (top !== z) {
      top = z;
      index++;
    }
    core.send({
      op: "Planned",
      volume,
      index,
      spiral: false,
      layer: {
        z,
        height,
        width,
        skinWidth: width,
        roads: [{ role: closed ? "Outer" : "Infill", points }],
      },
    });
  }
  const model = finish(core, palette);
  if (model.sublayers) model.beadProfile = core.beadProfile(model.chunks);
  return model;
}

// Pack test inputs through the same 3MF importer used by a browser worker.
function project(files, vertices, triangles, version = "") {
  const xml = `<model>${version}<resources><object id="1"><mesh><vertices>${vertices}</vertices><triangles>${triangles}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
  return slicer(binary).geometry(
    zipSync({ ...files, "3D/3dmodel.model": strToU8(xml) }),
    2,
    "",
  );
}
export function projectPalette(files) {
  const { colors, mixing } = project(
    files,
    '<vertex x="0" y="0" z="0"/>',
    '<triangle v1="0" v2="0" v3="0"/>',
  );
  return Palette.fromMesh(colors, mixing);
}
export function surfacePaint({ vertices, faces, paint, paintEncoding }) {
  let points = "",
    triangles = "";
  for (let i = 0; i < vertices.length; i += 3)
    points += `<vertex x="${vertices[i]}" y="${vertices[i + 1]}" z="${vertices[i + 2]}"/>`;
  for (let i = 0; i < faces.length; i += 3)
    triangles += `<triangle v1="${faces[i]}" v2="${faces[i + 1]}" v3="${faces[i + 2]}" paint_color="${paint[i / 3]}"/>`;
  const {
    groups: [g],
  } = project(
    {},
    points,
    triangles,
    paintEncoding === "prusa-v2"
      ? '<metadata name="slic3rpe:MmPaintingVersion">2</metadata>'
      : "",
  );
  const worker = slicer(binary);
  worker.surface(0, g);
  return (x, y, z, depth) =>
    worker.send({ op: "Lookup", volume: 0, point: [x, y, z], depth, base: 0 });
}

export const { colorMixMedium } = renderCore(binary);
