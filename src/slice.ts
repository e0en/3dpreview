import init, { type CrossSection } from "manifold-3d";
import wasm from "manifold-3d/manifold.wasm?url";
import { parse, type PrintPath } from "./path.ts";
import { painted } from "./paint.ts";
import { solid, type Volume } from "./solid.ts";
import type { SliceSettings } from "./sliceSettings.ts";

import { fill, infill } from "./infill.ts";
const skins = 3;

function* paths(
  volumes: Volume[],
  min: number[],
  max: number[],
  { nozzle, layerHeight, infillPattern, infillDensity }: SliceSettings,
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
  const stacks = volumes.map((v) => ({ ...v, sections: [] as CrossSection[] }));
  for (let i = 0; i < count; i++) {
    if (i % 10 === 0) progress?.(`Slicing layer ${i + 1} of ${count}…`);
    const z = Math.min(size[2], (i + 1) * layerHeight);
    const height = z - i * layerHeight;
    for (const { body, sections, tool, paint } of stacks) {
      // Keep three neighbours on each side to find exposed top and bottom skins.
      for (let j = sections.length; j <= Math.min(i + skins, count - 1); j++) {
        const mid =
          (j * layerHeight + Math.min(size[2], (j + 1) * layerHeight)) / 2;
        sections.push(body.slice(min[2] + mid));
      }
      const section = sections[i];
      for (const inset of [0.5, 1.5]) {
        const wall = section.offset(-width * inset, "Miter");
        const simple = wall.simplify(0.01);
        for (const points of simple.toPolygons())
          yield* painted(
            { points, z, height, width, closed: true, tool },
            paint,
            min[2],
          );
        simple.delete();
        wall.delete();
      }
      const inside = section.offset(-2 * width, "Miter");
      let dense = inside;
      if (infillDensity < 100 && i >= skins && i + skins < count) {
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
      for (const points of fill(dense.toPolygons(), width, i % 2 ? 1 : 0))
        yield* painted(
          { points, z, height, width, closed: false, tool },
          paint,
          min[2],
        );
      if (dense !== inside) dense.delete();
      inside.delete();
      if (i >= skins) sections[i - skins].delete();
    }
  }
}

export async function sliceModel(
  bytes: Uint8Array,
  name: string,
  settings: SliceSettings,
  progress?: (message: string) => void,
) {
  const api = await init({ locateFile: () => wasm });
  api.setup();
  const { volumes, palette, repair } = await solid(api, bytes, name);
  const bounds = volumes.map((v) => v.body.boundingBox());
  const min = [0, 1, 2].map((i) => Math.min(...bounds.map((b) => b.min[i])));
  const max = [0, 1, 2].map((i) => Math.max(...bounds.map((b) => b.max[i])));
  const model = parse(paths(volumes, min, max, settings, progress), palette);
  model.sliceSettings = settings;
  model.repair = repair;
  // The source bounds include the wall thickness and exclude the seam lift.
  model.low = [min[0], min[1], 0];
  model.high = [max[0], max[1], max[2] - min[2]];
  return model;
}
