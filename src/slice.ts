import init, { type SimplePolygon } from "manifold-3d";
import wasm from "manifold-3d/manifold.wasm?url";
import { stride, type Model, type ReportMemory } from "./path.ts";
import { restorePaint, type PaintData, type Paint } from "./paint.ts";
import { Palette, type Spectrum } from "./palette.ts";
import { solid, type Volume } from "./solid.ts";
import {
  sliceRules,
  skinLayers as skins,
  type SliceSettings,
} from "./sliceSettings.ts";
import { begin, finish } from "./batch.ts";
import { loadSlicer } from "./core.ts";

const paints: Paint[] = [];
const core = await loadSlicer((volume, x, y, z, depth) =>
  paints[volume]!(x, y, z, depth),
);
type Stack = Omit<Volume, "body"> & {
  section: (layer: number) => SimplePolygon[];
};
type Layers = {
  settings: SliceSettings;
  min: number[];
  max: number[];
  count: number;
};
type LayerRange = { start: number; end: number };
export type LayerTask = Layers & {
  module?: WebAssembly.Module;
  range: LayerRange;
  volumes: {
    tool: number;
    fuzzy?: Volume["fuzzy"];
    paint?: PaintData;
    contours: SimplePolygon[][];
  }[];
  texture?: MessagePort;
  spectrum?: MessagePort;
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
      const section = body.slice(min[2] + mid);
      try {
        return section.toPolygons();
      } finally {
        section.delete();
      }
    },
  };
}

type Planned = { index: number; layer: object };
// Send each contour once. Rust retains a sliding window for exposed skins.
function plan(
  volumes: Stack[],
  { min, max, count, settings }: Layers,
  { start, end }: LayerRange,
  progress?: (layer: number) => void,
  collect = false,
) {
  const planned: Planned[] = [];
  const { spiralVase, infillDensity } = settings;

  const reach = spiralVase || infillDensity === 100 ? 0 : skins;
  let first = Math.max(0, start - reach);
  for (let i = start; i < end; i++) {
    if ((i - start) % 10 === 0) progress?.(i - start + 1);
    const stop = Math.min(count, i + reach + 1);
    for (const [volume, { section }] of volumes.entries()) {
      const sections = [];
      for (let j = first; j < stop; j++) sections.push(section(j));
      const layer = core.send<object>({
        emit: !collect,
        op: "Layer",
        settings,
        index: i,
        height: max[2] - min[2],
        volume,
        start: i === start,
        sections,
      });
      if (collect) planned.push({ index: i, layer });
    }
    first = stop;
  }
  return planned;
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

// Firefox can stall if a port with a queued message moves between workers.
// Keep pending state in the coordinator and give each batch a fresh port.
function chain<T>(initial: T) {
  let pending: Promise<T> = Promise.resolve(initial);
  return (ports: MessagePort[]) => {
    const { port1, port2 } = new MessageChannel();
    pending.then((state) => port1.postMessage(state));
    pending = receive<T>(port1).then((state) => {
      port1.close();
      return state;
    });
    ports.push(port2);
    return port2;
  };
}

function receive<T>(port: MessagePort) {
  return new Promise<T>((resolve) => {
    port.onmessage = ({ data }) => resolve(data);
  });
}

// Each layer worker belongs to one model. Its paint trees are sent only once.

export async function sliceRange({
  volumes,
  range,
  texture: random,
  spectrum,
  sublayers,
  ...layers
}: LayerTask) {
  const first = layers.settings.spiralVase
    ? range.start
    : Math.max(0, range.start - skins);
  const stacks = volumes.map(({ tool, fuzzy, paint, contours }, index) => {
    if (paint) paints[index] = restorePaint(paint);
    return {
      tool,
      fuzzy,
      paint: paints[index],
      section: (i: number) => contours[i - first],
    };
  });
  if (layers.settings.spiralVase)
    return plan(stacks, layers, range, undefined, true);
  const palette = Object.assign(new Palette(), sublayers);
  begin(core, stacks, layers.min[2], palette, !!random, !!spectrum);
  plan(stacks, layers, range);
  if (random) {
    const seed = await receive<number>(random);
    random.postMessage(core.send<number>({ op: "Seed", seed }));
    random.close();
    core.send({ op: "Apply" });
  }
  return finish(
    core,
    palette,
    spectrum ? await receive<Spectrum>(spectrum) : undefined,
    spectrum,
  );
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
  const vase: Planned[][] = [];
  let next = 0,
    completed = 0,
    pathBytes = 0;
  // Batches are dispatched in order. Only the shared neighbours need to be retained.
  const caches = stacks.map(() => [] as SimplePolygon[][]);
  const spiral = layers.settings.spiralVase;
  const texture = !spiral && stacks.some((s) => s.fuzzy) ? chain(1) : undefined;
  const spectrum =
    !spiral && palette.mixes.size
      ? chain(Object.fromEntries(palette.mixes))
      : undefined;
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
        cache.push(stack.section(j));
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
      const part = await new Promise<Model | null | Planned[]>(
        (resolve, reject) => {
          worker.onerror = worker.onmessageerror = () =>
            reject(Error("Layer worker failed"));
          worker.onmessage = ({ data }) =>
            data.error ? reject(Error(data.error)) : resolve(data.model);
          const ports: MessagePort[] = [];
          const task: LayerTask = {
            module: initial ? core.module : undefined,
            ...layers,
            range,
            volumes: volumes(range, initial),
            texture: texture?.(ports),
            spectrum: spectrum?.(ports),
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
  if (spiral) {
    begin(core, stacks, layers.min[2], palette, false, false, report);
    for (const batch of vase)
      for (const record of batch)
        core.send({ op: "Planned", volume: 0, spiral: true, ...record });
    return finish(core, palette) ?? undefined;
  }
  const printed = parts.filter((part) => part !== null);
  if (!printed.length) return;
  const model = joinLayers(printed);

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
  const error = sliceRules(core).settingsError(settings);
  if (error) throw Error(error);
  // Account for the input, mesh data and working copies in WASM.
  const meshBytes = bytes.byteLength * 8;
  report?.(meshBytes);
  // Layer workers only need the Rust planner. Load Manifold in the mesh worker.
  const api = await init({ locateFile: () => wasm });
  api.setup();
  const { volumes, palette, repair } = await solid(
    core,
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
  const count = core.send<number>({
    op: "Count",
    volumes: volumes.length,
    painted: volumes.some((v: Volume) => !!v.paint),
    height: max[2] - min[2],
    settings,
  });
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
      if (model) model.colors = palette.colors;
    }
  }
  if (!model) {
    stacks.forEach((v, i) => (paints[i] = v.paint));
    begin(core, stacks, min[2], palette, false, false, report, meshBytes);
    plan(stacks, layers, { start: 0, end: count }, update);
    model = finish(core, palette) ?? undefined;
    if (!model) throw Error("No printable paths. The model may be too thin.");
  }
  if (model.sublayers) model.beadProfile = core.beadProfile(model.chunks);
  if (palette.mixes.size) model.colorMix = "spectrum";
  model.sliceSettings = settings;
  model.repair = repair;
  // The source bounds include the wall thickness and exclude the seam lift.
  model.low = [min[0], min[1], 0];
  model.high = [max[0], max[1], max[2] - min[2]];
  return model;
}
