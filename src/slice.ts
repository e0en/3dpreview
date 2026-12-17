import init, { type CrossSection, type SimplePolygon } from "manifold-3d";
import wasm from "manifold-3d/manifold.wasm?url";
import {
  beadProfile,
  NoPrintablePaths,
  parse,
  stride,
  type Model,
  type PrintPath,
  type ReportMemory,
} from "./path.ts";
import { painted, restorePaint, type PaintData, type Paint } from "./paint.ts";
import { Palette, physicalTool } from "./palette.ts";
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

// The previous turn determines the next seam. Keep one continuous stream
// through parse so that distance and ring angles span worker boundaries.
function* spiralPaths(roads: Iterable<PrintPath>) {
  let previous: SimplePolygon | undefined;
  let turns = 0;
  for (const road of roads) {
    if (!road.closed) {
      yield road;
      continue;
    }
    if (turns++ < skins) {
      previous = road.points;
      yield road;
    } else {
      const turn = spiralTurn(
        previous!,
        road.points,
        road.z,
        road.height,
        road.width,
        road.tool,
      );
      previous = turn.loop;
      yield turn.path;
    }
  }
}

// Keep the same texture on repeated previews, with fresh offsets each layer.
function wallTexture(seed = 1) {
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  const apply = (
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
  return { apply, seed: () => seed };
}

type Stack = Omit<Volume, "body"> & {
  section: (layer: number) => CrossSection;
};
type Layers = {
  settings: SliceSettings;
  min: number[];
  max: number[];
  count: number;
};
type LayerRange = { start: number; end: number };
export type LayerTask = Layers & {
  range: LayerRange;
  volumes: {
    tool: number;
    fuzzy?: Volume["fuzzy"];
    paint?: PaintData;
    contours: SimplePolygon[][];
  }[];
  texture?: Handoff;
  spectrum?: Handoff;
  mixes?: Palette["mixes"];
  sublayers?: Pick<Palette, "sublayers" | "colors">;
};

function sections(
  { body, ...volume }: Volume,
  { min, max, settings: { layerHeight } }: Layers,
): Stack {
  return {
    ...volume,
    section(layer) {
      const mid =
        (layer * layerHeight +
          Math.min(max[2] - min[2], (layer + 1) * layerHeight)) /
        2;
      return body.slice(min[2] + mid);
    },
  };
}

type Road = PrintPath & Pick<Volume, "paint" | "fuzzy">;

function* finishPaths(
  roads: Iterable<Road>,
  minZ: number,
  texture?: ReturnType<typeof wallTexture>,
) {
  for (const road of roads) {
    if (texture && road.fuzzy)
      road.points = texture.apply(road.points, road.fuzzy);
    if (road.paint) yield* painted(road, road.paint, minZ);
    else yield road;
  }
}

function* paths(
  volumes: Stack[],
  {
    min,
    max,
    count,
    settings: { nozzle, layerHeight, spiralVase, infillPattern, infillDensity },
  }: Layers,
  { start, end }: LayerRange,
  progress?: (layer: number) => void,
): Generator<Road> {
  const width = nozzle * 1.125;
  const heightLimit = max[2] - min[2];

  if (
    spiralVase &&
    (volumes.length !== 1 || volumes[0].paint || count <= skins)
  )
    throw Error(
      "Spiral vase requires one unpainted solid taller than three layers.",
    );

  const stacks = volumes.map((v) => ({ ...v, sections: [] as CrossSection[] }));
  for (let i = start; i < end; i++) {
    const first = spiralVase ? i : Math.max(0, i - skins);
    if ((i - start) % 10 === 0) progress?.(i - start + 1);
    const z = Math.min(heightLimit, (i + 1) * layerHeight);
    const height = z - i * layerHeight;
    for (const { section: at, sections, tool, paint, fuzzy } of stacks) {
      // Keep three neighbours on each side to find exposed top and bottom skins.
      for (
        let j = first + sections.length;
        j <= (spiralVase ? i : Math.min(i + skins, count - 1));
        j++
      ) {
        sections.push(at(j));
      }
      const section = sections[i - first];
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
          yield { points: loops[0], z, height, width, closed: true, tool };
        } else {
          for (const loop of loops) {
            yield {
              points: loop,
              z,
              height,
              width,
              closed: true,
              tool,
              paint,
              fuzzy:
                i > 0 && (wallIndex === 0 || fuzzy?.mode === "all")
                  ? fuzzy
                  : undefined,
            };
          }
        }
      }
      if (spiralVase && i >= skins) {
        sections.shift()!.delete();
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
          const overlap = core.intersect(sections[j - first]);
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
        yield {
          points,
          z,
          height,
          width: skinWidth,
          skin: i === count - 1,
          closed: false,
          tool,
          paint,
        };
      if (dense !== inside) dense.delete();
      inside.delete();
      if (spiralVase || i >= skins) sections.shift()!.delete();
    }
  }
  for (const { sections } of stacks)
    for (const section of sections) section.delete();
}

// Each batch starts a new extrusion run and numbers its segments from zero.
function joinLayers(parts: Model[]) {
  const model = parts[0];
  for (const part of parts.slice(1)) {
    // Local tool slots follow first use, which can differ between batches.
    const slots = part.tools.map((tool) => {
      const index = model.tools.indexOf(tool);
      if (index !== -1) return index;
      if (model.tools.length === 32)
        throw Error("Up to 32 filaments are supported.");
      return model.tools.push(tool) - 1;
    });
    const segments = model.layers.at(-1)!;
    const runs = model.chunks.at(-1)!.at(12 - stride)! + 1;
    for (const chunk of part.chunks) {
      for (let i = 0; i < chunk.length; i += stride) {
        const slot = chunk[i + 8] & 31;
        chunk[i + 8] += slots[slot] - slot;
        chunk[i + 12] += runs;
      }
      model.chunks.push(chunk);
    }
    for (const layer of part.layers) model.layers.push(segments + layer);
  }
  return model;
}

const manifold = init({ locateFile: () => wasm }).then((api) => {
  api.setup();
  return api;
});

type Handoff = { previous?: MessagePort; following?: MessagePort };

// Connect batches in dispatch order, regardless of which worker finishes first.
function chain() {
  let input: MessagePort | undefined;
  return (last: boolean, ports: MessagePort[]) => {
    const previous = input;
    const channel = last ? undefined : new MessageChannel();
    input = channel?.port2;
    if (previous) ports.push(previous);
    if (channel) ports.push(channel.port1);
    return { previous, following: channel?.port1 };
  };
}
function receive<T>(port: MessagePort) {
  return new Promise<T>((resolve) => {
    port.onmessage = ({ data }) => {
      port.close();
      resolve(data);
    };
  });
}

// Each layer worker belongs to one model. Its paint trees are sent only once.
const paints: Paint[] = [];
export async function sliceRange({
  volumes,
  range,
  texture: random,
  spectrum,
  mixes,
  sublayers,
  ...layers
}: LayerTask) {
  const api = await manifold;
  const first = layers.settings.spiralVase
    ? range.start
    : Math.max(0, range.start - skins);
  const stacks = volumes.map(({ tool, fuzzy, paint, contours }, index) => {
    if (paint) paints[index] = restorePaint(paint);
    return {
      tool,
      fuzzy,
      paint: paints[index],
      section: (i: number) => new api.CrossSection(contours[i - first]),
    };
  });
  let roads: Iterable<Road> = paths(stacks, layers, range);
  if (layers.settings.spiralVase) return Array.from(roads);
  if (random) {
    // Compute geometry concurrently. Only the random sequence must advance in layer order.
    roads = Array.from(roads);
    const seed = random.previous ? await receive<number>(random.previous) : 1;
    const texture = wallTexture(seed);
    for (const road of roads)
      if (road.fuzzy) road.points = texture.apply(road.points, road.fuzzy);
    random.following?.postMessage(texture.seed());
    random.following?.close();
  }
  const palette = Object.assign(new Palette(), sublayers);
  let finished: Iterable<PrintPath> = finishPaths(roads, layers.min[2]);
  if (spectrum) {
    // Resolve paint in parallel before waiting for the fractional shares.
    finished = Array.from(finished);
    const state = spectrum.previous
      ? await receive<Palette["mixes"]>(spectrum.previous)
      : mixes!;
    for (const path of finished) {
      if (!palette.sublayers.has(path.tool))
        path.tool = physicalTool(state, path.tool, path.z);
    }
    spectrum.following?.postMessage(state);
    spectrum.following?.close();
  }
  try {
    return parse(finished, palette);
  } catch (error) {
    // A gap between disconnected shells can span an entire batch.
    if (error instanceof NoPrintablePaths) return null;
    throw error;
  }
}

async function parallelLayers(
  layers: Layers,
  stacks: Stack[],
  palette: Palette,
  workers: number,
  update: (layer: number) => void,
  report?: ReportMemory,
) {
  const { count } = layers;
  // Queue several batches per worker so detailed layers don't stall the whole job.
  // Give each solid skin its own batch when paint lookup dominates the layer.
  const edge = palette.mixes.size ? skins : 0;
  const interior = Math.min(
    count - 2 * edge,
    Math.max(workers * 3, Math.ceil(count / 32)),
  );
  const batches = interior + 2 * edge;
  function boundary(i: number) {
    if (i < edge) return i;
    if (i > batches - edge) return count - (batches - i);
    return edge + Math.floor(((count - 2 * edge) * (i - edge)) / interior);
  }
  const pool: Worker[] = [];
  const parts: (Model | null)[] = [];
  const vase: PrintPath[][] = [];
  let next = 0,
    completed = 0,
    pathBytes = 0;
  // Batches are dispatched in order. Only the shared neighbours need to be retained.
  const caches = stacks.map(() => [] as SimplePolygon[][]);
  const spiral = layers.settings.spiralVase;
  const texture = !spiral && stacks.some((s) => s.fuzzy) ? chain() : undefined;
  const spectrum = !spiral && palette.mixes.size ? chain() : undefined;
  const sublayers =
    !spiral && palette.sublayers.size
      ? { sublayers: palette.sublayers, colors: palette.colors }
      : undefined;
  let first = 0;
  function volumes({ start, end }: LayerRange, initial: boolean) {
    const from = spiral ? start : Math.max(0, start - skins);
    const result = stacks.map((stack, index) => {
      const cache = caches[index];
      cache.splice(0, from - first);
      for (
        let j = from + cache.length;
        j < Math.min(count, end + (spiral ? 0 : skins));
        j++
      ) {
        const section = stack.section(j);
        cache.push(section.toPolygons());
        section.delete();
      }
      return {
        tool: stack.tool,
        fuzzy: stack.fuzzy,
        paint: initial ? stack.paint?.data : undefined,
        contours: cache,
      };
    });
    first = from;
    return result;
  }
  async function consume() {
    const worker = new Worker(self.location.href, { type: "module" });
    pool.push(worker);
    let initial = true;
    while (next < batches) {
      const index = next++;
      const range = { start: boundary(index), end: boundary(index + 1) };
      const part = await new Promise<Model | null | PrintPath[]>(
        (resolve, reject) => {
          worker.onerror = worker.onmessageerror = () =>
            reject(Error("Layer worker failed"));
          worker.onmessage = ({ data }) =>
            data.error ? reject(Error(data.error)) : resolve(data.model);
          const ports: MessagePort[] = [];
          const last = next === batches;
          const task: LayerTask = {
            ...layers,
            range,
            volumes: volumes(range, initial),
            texture: texture?.(last, ports),
            spectrum: spectrum?.(last, ports),
            mixes: spectrum && index === 0 ? palette.mixes : undefined,
            sublayers,
          };
          worker.postMessage(task, ports);
          initial = false;
        },
      );
      if (Array.isArray(part)) vase[index] = part;
      else parts[index] = part;
      completed += range.end - range.start;
      update(completed);
      if (part && !Array.isArray(part))
        pathBytes +=
          part.layers.at(-1)! * stride * Float32Array.BYTES_PER_ELEMENT;
      report?.(2 * pathBytes);
    }
  }
  try {
    await Promise.all(Array.from({ length: workers }, consume));
  } catch {
    // Retry on the original mesh if nested workers are unavailable or a batch failed.
    return undefined;
  } finally {
    for (const worker of pool) worker.terminate();
  }
  if (spiral) return parse(spiralPaths(vase.flat()), palette, report);
  const printed = parts.filter((part) => part !== null);
  if (!printed.length) return;
  const model = joinLayers(printed);
  if (model.sublayers) model.beadProfile = beadProfile(model.chunks);
  return model;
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
  const api = await manifold;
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
  if (
    min.some((v) => Math.abs(v) > 1e7) ||
    max.some((v, i) => !(v > min[i] && v - min[i] <= 2000))
  )
    throw Error("Expected a solid up to 2 m per axis.");
  const count = Math.ceil((max[2] - min[2]) / settings.layerHeight - 1e-5) || 1;
  const layers = { min, max, count, settings };
  const stacks = volumes.map((v) => sections(v, layers));
  const update = (layer: number) =>
    progress?.(`Slicing layer ${layer} of ${count}…`);

  let model: Model | undefined;
  if (
    typeof Worker !== "undefined" &&
    typeof document === "undefined" &&
    (palette.mixes.size ||
      palette.sublayers.size ||
      volumes.reduce((n, v) => n + v.body.numTri(), 0) >= 5000)
  ) {
    const memory =
      (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4;
    // Bound per-worker copies of the paint geometry and its spatial index.
    const paintBytes = stacks.reduce((n, { paint }) => {
      if (!paint) return n;
      const { positions, tools, tree } = paint.data;
      return (
        n +
        positions.buffer.byteLength +
        tools.byteLength +
        (tree.indirectBuffer?.byteLength ?? 0) +
        tree.roots.reduce((sum, r) => sum + r.byteLength, 0)
      );
    }, 0);
    const workerBytes = 32 * 1024 ** 2 + paintBytes;
    const workers = Math.min(
      settings.spiralVase ? 6 : 12,
      navigator.hardwareConcurrency || 1,
      Math.floor((memory * 1024 ** 3) / 8 / workerBytes),
      Math.floor(count / (palette.mixes.size ? 4 : 20)),
    );
    if (workers > 1) {
      const workingBytes = meshBytes + workers * workerBytes;
      report?.(workingBytes);
      model = await parallelLayers(
        layers,
        stacks,
        palette,
        workers,
        update,
        (bytes) => report?.(workingBytes + bytes),
      );
      if (model) model.colors = palette.resolve();
    }
  }
  if (!model) {
    const roads = paths(stacks, layers, { start: 0, end: count }, update);
    model = parse(
      settings.spiralVase
        ? spiralPaths(roads)
        : finishPaths(roads, min[2], wallTexture()),
      palette,
      report,
      meshBytes,
    );
  }
  if (palette.mixes.size) model.colorMix = "spectrum";
  model.sliceSettings = settings;
  model.repair = repair;
  // The source bounds include the wall thickness and exclude the seam lift.
  model.low = [min[0], min[1], 0];
  model.high = [max[0], max[1], max[2] - min[2]];
  return model;
}
