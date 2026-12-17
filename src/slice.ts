import init, { type CrossSection, type SimplePolygon } from "manifold-3d";
import wasm from "manifold-3d/manifold.wasm?url";
import { parse, type PrintPath, type ReportMemory } from "./path.ts";
import { painted } from "./paint.ts";
import { solid, type Volume } from "./solid.ts";
import type { SliceSettings } from "./sliceSettings.ts";

import { angledFill, infill } from "./infill.ts";

const skins = 3;

// Match adjacent contours by perimeter distance, starting near the previous
// turn's endpoint. Blend the outlines while climbing one layer per turn.
function spiralTurn(
  previous: SimplePolygon,
  current: SimplePolygon,
  z: number,
  height: number,
  width: number,
  tool: number,
) {
  const distance = (a: SimplePolygon[number], b: SimplePolygon[number]) =>
    Math.hypot(a[0] - b[0], a[1] - b[1]);
  let start = 0;
  for (let i = 1; i < current.length; i++)
    if (
      distance(previous[0], current[i]) < distance(previous[0], current[start])
    )
      start = i;
  const loop = current.slice(start).concat(current.slice(0, start));
  const lengths = (points: SimplePolygon) => {
    const arc = [0];
    for (let i = 0; i < points.length; i++)
      arc.push(arc[i] + distance(points[i], points[(i + 1) % points.length]));
    return arc;
  };
  const before = lengths(previous),
    after = lengths(loop);
  const points: SimplePolygon = [previous[0]],
    spiralZ = [z - height];
  let j = 0;
  for (let i = 1; i < loop.length; i++) {
    const t = after[i] / after[loop.length];
    const target = t * before[previous.length];
    while (j + 1 < previous.length && before[j + 1] < target) j++;
    const fraction = (target - before[j]) / (before[j + 1] - before[j]);
    const a = previous[j],
      b = previous[(j + 1) % previous.length];
    const x = a[0] + fraction * (b[0] - a[0]),
      y = a[1] + fraction * (b[1] - a[1]);
    points.push([x + t * (loop[i][0] - x), y + t * (loop[i][1] - y)]);
    spiralZ.push(z - height * (1 - t));
  }
  points.push(loop[0]);
  spiralZ.push(z);
  return {
    loop,
    path: { points, spiralZ, z, height, width, tool, closed: false },
  };
}

// Keep the same texture on repeated previews, with fresh offsets each layer.
function wallTexture() {
  let seed = 1;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  return (
    loop: SimplePolygon,
    { spacing, thickness }: NonNullable<Volume["fuzzy"]>,
  ) => {
    const points: SimplePolygon = [];
    let next = spacing * (0.25 + 0.5 * random());
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i],
        b = loop[(i + 1) % loop.length];
      const dx = b[0] - a[0],
        dy = b[1] - a[1];
      const length = Math.hypot(dx, dy);
      points.push(a);
      while (next < length) {
        if (points.length >= 1_000_000) throw Error("Layer is too complex.");
        const offset = (2 * random() - 1) * thickness;
        points.push([
          a[0] + (dx * next - dy * offset) / length,
          a[1] + (dy * next + dx * offset) / length,
        ]);
        next += spacing * (0.75 + 0.5 * random());
      }
      next -= length;
    }
    return points;
  };
}

function* paths(
  volumes: Volume[],
  min: number[],
  max: number[],
  {
    nozzle,
    layerHeight,
    spiralVase,
    infillPattern,
    infillDensity,
  }: SliceSettings,
  progress?: (message: string) => void,
): Generator<PrintPath> {
  const width = nozzle * 1.125;
  const size = max.map((v, i) => v - min[i]);
  if (
    min.some((v) => Math.abs(v) > 1e7) ||
    size.some((d) => !(d > 0 && d <= 2000))
  )
    throw Error("Expected a solid up to 2 m per axis.");
  const count = Math.ceil(size[2] / layerHeight - 1e-5) || 1;
  if (
    spiralVase &&
    (volumes.length !== 1 || volumes[0].paint || count <= skins)
  )
    throw Error(
      "Spiral vase requires one unpainted solid taller than three layers.",
    );
  let previous: SimplePolygon | undefined;
  const texture = wallTexture();
  const stacks = volumes.map((v) => ({ ...v, sections: [] as CrossSection[] }));
  for (let i = 0; i < count; i++) {
    if (i % 10 === 0) progress?.(`Slicing layer ${i + 1} of ${count}…`);
    const z = Math.min(size[2], (i + 1) * layerHeight);
    const height = z - i * layerHeight;
    for (const { body, sections, tool, paint, fuzzy } of stacks) {
      // Keep three neighbours on each side to find exposed top and bottom skins.
      for (
        let j = sections.length;
        j <= (spiralVase ? i : Math.min(i + skins, count - 1));
        j++
      ) {
        const mid =
          (j * layerHeight + Math.min(size[2], (j + 1) * layerHeight)) / 2;
        sections.push(body.slice(min[2] + mid));
      }
      const section = sections[i];
      const perimeters = spiralVase ? 1 : 2;
      // A flattened strand has a rectangular center and two semicircular ends.
      const beadOverlap = height * (1 - Math.PI / 4);
      for (let wallIndex = 0; wallIndex < perimeters; wallIndex++) {
        const inset = width / 2 + wallIndex * (width - beadOverlap);
        const wall = section.offset(-inset, "Miter");
        const simple = wall.simplify(0.01);
        const loops = simple.toPolygons();
        simple.delete();
        wall.delete();
        if (spiralVase) {
          if (loops.length !== 1)
            throw Error(
              "Spiral vase needs a single continuous contour on every layer. Check for holes, separate parts or thin walls.",
            );
          const loop = loops[0];
          if (i >= skins) {
            const turn = spiralTurn(previous!, loop, z, height, width, tool);
            previous = turn.loop;
            yield turn.path;
          } else {
            previous = loop;
            yield { points: loop, z, height, width, closed: true, tool };
          }
        } else {
          for (const loop of loops) {
            const points =
              fuzzy && i > 0 && (wallIndex === 0 || fuzzy.mode === "all")
                ? texture(loop, fuzzy)
                : loop;
            yield* painted(
              { points, z, height, width, closed: true, tool },
              paint,
              min[2],
            );
          }
        }
      }
      if (spiralVase && i >= skins) {
        section.delete();
        continue;
      }
      const inside = section.offset(
        -perimeters * (width - beadOverlap) + 0.15 * width,
        "Miter",
      );
      let dense = inside;
      if (
        !spiralVase &&
        infillDensity < 100 &&
        i >= skins &&
        i + skins < count
      ) {
        let core = inside;
        for (let j = i - skins; j <= i + skins; j++) {
          if (j === i) continue;
          const overlap = core.intersect(sections[j]);
          if (core !== inside) core.delete();
          core = overlap;
        }
        dense = inside.subtract(core);
        if (infillDensity > 0) {
          for (const { points, closed } of infill(
            core,
            infillPattern,
            width / (infillDensity / 100),
            i,
            z,
          ))
            yield { points, z, height, width, closed, tool };
        }
        core.delete();
      }
      // CORE One uses a 0.42 mm top line with a 0.4 mm nozzle.
      const skinWidth = i === count - 1 ? nozzle * 1.05 : width;
      const spacing = skinWidth - beadOverlap;
      for (const points of angledFill(
        dense.toPolygons(),
        spacing,
        i % 2 ? -45 : 45,
      ))
        yield* painted(
          {
            points,
            z,
            height,
            width: skinWidth,
            skin: i === count - 1,
            closed: false,
            tool,
          },
          paint,
          min[2],
        );
      if (dense !== inside) dense.delete();
      inside.delete();
      if (spiralVase) section.delete();
      else if (i >= skins) sections[i - skins].delete();
    }
  }
}

export async function sliceModel(
  bytes: Uint8Array,
  name: string,
  settings: SliceSettings,
  progress?: (message: string) => void,
  mtl = "",
  report?: ReportMemory,
) {
  // Account for the input, mesh data and working copies in WASM.
  const meshBytes = bytes.byteLength * 8;
  report?.(meshBytes);
  const api = await init({ locateFile: () => wasm });
  api.setup();
  const { volumes, palette, repair } = await solid(
    api,
    bytes,
    name,
    settings.spiralVase,
    mtl,
  );
  const bounds = volumes.map((v) => v.body.boundingBox());
  const min = [0, 1, 2].map((i) => Math.min(...bounds.map((b) => b.min[i])));
  const max = [0, 1, 2].map((i) => Math.max(...bounds.map((b) => b.max[i])));
  const model = parse(
    paths(volumes, min, max, settings, progress),
    palette,
    report,
    meshBytes,
  );
  if (palette.mixes.size) model.colorMix = "spectrum";
  model.sliceSettings = settings;
  model.repair = repair;
  // The source bounds include the wall thickness and exclude the seam lift.
  model.low = [min[0], min[1], 0];
  model.high = [max[0], max[1], max[2] - min[2]];
  return model;
}
