import { reflectionFor, zoomFor, type CameraCore } from "./framing.ts";
import layouts from "./sceneLayout.json" with { type: "json" };
import { detectColorMix, type View } from "./material.ts";
import { chunkSize, stride, type Model, type ReportMemory } from "./path.ts";
import { Palette } from "./palette.ts";

type Core = CameraCore & {
  rotation_bounds(
    lx: number,
    ly: number,
    lz: number,
    hx: number,
    hy: number,
    hz: number,
    inside: boolean,
  ): number;
  memory: WebAssembly.Memory;
  input(length: number): number;
  repair(vertices: number, vase: boolean, project: boolean): number;
  mesh(kind: number, len: number): number;
  stream(binary: boolean, len: number, archive: boolean): number;
  slice(): number;
  metadata(): number;
  lighting(): number;
  png_start(width: number, height: number): number;
  png_write(last: boolean): number;
  png_tiles(width: number, height: number): number;
  density_layout(
    x: number,
    y: number,
    z: number,
    transmitting: boolean,
    columns: number,
    single: boolean,
  ): number;
  sample_weight(sample: number): number;
  jitter(sample: number, radius: number, vertical: boolean): number;
  shade_reset(): number;
  shade_end(first: number): number;
  shade_msaa(): void;
  shade_record(first: number, end: number, ms: number): void;
  next_shadow_rows(
    previous: number,
    elapsed: number,
    remaining: number,
  ): number;
  refinement_batches(ms: number): number;
  camera_frame(
    w: number,
    h: number,
    width: number,
    height: number,
    x: number,
    y: number,
    zoom: number,
  ): number;
  camera(
    az: number,
    el: number,
    lx: number,
    ly: number,
    lz: number,
    hx: number,
    hy: number,
    hz: number,
    grid: number,
    columns: number,
  ): number;
  surface(volume: number): void;

  sample(count: number): number;
  rings(next: number): void;
  profile(): number;
  medium(
    color: number,
    clear: number,
    reference: number,
    scatter: number,
  ): number;
};

type Geometry = {
  meshes: Float32Array[];
  positions?: Float32Array;
  tools?: Uint8Array;
};
type Description = {
  colors?: string[];
  volumes: {
    tool: number;
    fuzzy?: { spacing: number; thickness: number; all: boolean };
  }[];
  mixing?: import("./palette.ts").Mixing;
};

export function instantiate(
  module: WebAssembly.Module,
  source?: Uint8Array,
  emit?: (chunk: Float32Array) => void,
  groups: Geometry[] = [],
  png?: Uint8Array<ArrayBuffer>[],
) {
  const host = {
    png_output(ptr: number, length: number) {
      png!.push(new Uint8Array(core.memory.buffer, ptr, length).slice());
    },
    geometry(index: number, ptr: number, count: number, tools: number) {
      const g = (groups[index] ??= { meshes: [] });
      const positions = new Float32Array(
        core.memory.buffer,
        ptr,
        9 * count,
      ).slice();
      if (tools) {
        g.positions = positions;
        g.tools = new Uint8Array(core.memory.buffer, tools, count).slice();
      } else g.meshes.push(positions);
    },

    read(ptr: number, length: number, position: number): number {
      const bytes = source!.subarray(position, position + length);
      new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);

      return bytes.length;
    },
    output(ptr: number, count: number) {
      for (let i = 0; i < count; i += chunkSize)
        emit!(
          new Float32Array(
            core.memory.buffer,
            ptr + i * stride * 4,
            Math.min(count - i, chunkSize) * stride,
          ).slice(),
        );
    },
  };
  const instance = new WebAssembly.Instance(module, { host });
  const core = instance.exports as unknown as Core;
  return core;
}

export function pngStream(
  module: WebAssembly.Module,
  width: number,
  height: number,
) {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const core = instantiate(module, undefined, undefined, [], chunks);
  if (!core.png_start(width, height)) throw Error("Export failed.");
  let remaining = height;
  return {
    write(count: number, fill: (rows: Uint8ClampedArray<ArrayBuffer>) => void) {
      if (!Number.isInteger(count) || count < 1 || count > remaining)
        throw Error("Invalid PNG row count");
      const length = width * count * 4;
      const ptr = core.input(length);
      fill(new Uint8ClampedArray(core.memory.buffer, ptr, length));
      if (!core.png_write(count === remaining)) throw Error("Export failed.");
      remaining -= count;
    },
    finish() {
      if (remaining) throw Error("Incomplete PNG");
      return new Blob(chunks, { type: "image/png" });
    },
  };
}

function uploadChunk(core: Core, chunk: Float32Array) {
  const ptr = core.sample(chunk.length / stride);
  new Float32Array(core.memory.buffer, ptr, chunk.length).set(chunk);
}

// Use the same median ring aspect and height for imported and sliced paths.
function measureBeads(core: Core, chunks: Float32Array[]): [number, number] {
  for (const [i, chunk] of chunks.entries()) {
    uploadChunk(core, chunk);
    core.rings(chunks[i + 1]?.[12] ?? NaN);
  }
  const ptr = core.profile();
  const [width, height] = new Float64Array(core.memory.buffer, ptr, 2);
  return [width, height];
}

export function parseStream(
  module: WebAssembly.Module,
  bytes: Uint8Array,
  name: string,
  plate?: string,
  report?: ReportMemory,
  sourceBytes = bytes.length,
): { model: Model } | { plates: string[] } {
  const chunks: Float32Array[] = [];
  let used = sourceBytes;
  const core = instantiate(module, bytes, (chunk) => {
    chunks.push(chunk);
    used += chunk.byteLength;
    report?.(used + core.memory.buffer.byteLength);
  });
  const archive = /\.3mf$/i.test(name);
  if (archive && plate) {
    const encoded = new TextEncoder().encode(plate);
    const ptr = core.input(encoded.length);
    new Uint8Array(core.memory.buffer, ptr, encoded.length).set(encoded);
  }
  const size = core.stream(/\.bgcode$/i.test(name), bytes.length, archive);
  const meta = JSON.parse(
    new TextDecoder().decode(
      new Uint8Array(core.memory.buffer, core.metadata(), size),
    ),
  );
  if (meta.error) throw Error(meta.error);
  if (meta.plates) return { plates: meta.plates };
  const palette = Palette.fromMesh(meta.colors);
  const { layers, tools, low, high } = meta;
  const colors = palette.colors;
  const model: Model = { layers, tools, low, high, chunks, colors };
  if (chunks.length) model.beadProfile = measureBeads(core, chunks);
  const binaryName = meta.settings.plate
    ? name + " " + meta.settings.plate
    : name;
  if (/\.bgcode$/i.test(binaryName))
    model.colorMix = detectColorMix(tools, colors, binaryName, meta.settings);
  return { model };
}

// Worker-local memory is reused across calls. Copy the JSON before the next
// call can grow Wasm memory or replace the output buffer.
export function slicer(module: WebAssembly.Module) {
  let chunks: Float32Array[] = [];
  let report: ReportMemory | undefined;
  let used = 0;
  const groups: Geometry[] = [];
  const core = instantiate(
    module,
    undefined,
    (chunk) => {
      chunks.push(chunk);
      used += chunk.byteLength;
      report?.(used + core.memory.buffer.byteLength);
    },
    groups,
  );
  const { encode, send, result } = requests(core);
  return {
    module,
    send,
    surface(
      volume: number,
      { positions, tools }: { positions: Float32Array; tools: Uint8Array },
    ) {
      if (positions.length !== 9 * tools.length)
        throw Error("Invalid 3MF paint data.");
      const size = positions.byteLength + tools.byteLength;
      const ptr = core.input(size);
      const bytes = new Uint8Array(core.memory.buffer, ptr, size);
      bytes.set(
        new Uint8Array(
          positions.buffer,
          positions.byteOffset,
          positions.byteLength,
        ),
      );
      bytes.set(tools, positions.byteLength);
      core.surface(volume);
      report?.(used + core.memory.buffer.byteLength);
    },
    rotationBounds({ low, high, chunks }: Model, lookInside = false) {
      let el = 0,
        width = 0,
        height = 0;
      for (const chunk of chunks) {
        uploadChunk(core, chunk);
        const ptr = core.rotation_bounds(
          low[0],
          low[1],
          low[2],
          high[0],
          high[1],
          high[2],
          lookInside,
        );
        const [angle, w, h] = new Float64Array(core.memory.buffer, ptr, 3);
        el = angle;
        width = Math.max(width, w);
        height = Math.max(height, h);
      }
      return { el, width, height };
    },
    beadProfile(chunks: Float32Array[]) {
      return measureBeads(core, chunks);
    },
    repair(
      vertices: Float32Array,
      indices: Uint32Array,
      vase: boolean,
      project: boolean,
    ) {
      const ptr = core.input(vertices.byteLength + indices.byteLength);
      new Float32Array(core.memory.buffer, ptr, vertices.length).set(vertices);
      new Uint32Array(
        core.memory.buffer,
        ptr + vertices.byteLength,
        indices.length,
      ).set(indices);
      const { kind } = result<{ kind: Model["repair"] }>(
        core.repair(vertices.length / 3, vase, project),
      );
      return { kind, positions: groups.pop()!.meshes[0] };
    },
    geometry(bytes: Uint8Array, kind: number, mtl: string) {
      const library = encode.encode(mtl);
      const ptr = core.input(bytes.length + library.length);
      const input = new Uint8Array(
        core.memory.buffer,
        ptr,
        bytes.length + library.length,
      );
      input.set(bytes);
      input.set(library, bytes.length);
      const description = result<Description>(core.mesh(kind, bytes.length));
      return { ...description, groups: groups.splice(0) };
    },
    reset(callback?: ReportMemory, base = 0) {
      chunks = [];
      report = callback;
      used = base;
    },
    take() {
      const result = chunks;
      chunks = [];
      return result;
    },
  };
}

export function requests(core: Core) {
  const encode = new TextEncoder(),
    decode = new TextDecoder();
  function send<T = void>({
    op,
    ...data
  }: {
    op: string;
    [key: string]: unknown;
  }): T {
    const bytes = encode.encode(JSON.stringify({ op, data }));
    const ptr = core.input(bytes.length);
    new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
    const length = core.slice();
    return result<T>(length);
  }
  function result<T>(length: number): T {
    if (!length) return undefined as T;
    const result = JSON.parse(
      decode.decode(
        new Uint8Array(core.memory.buffer, core.metadata(), length),
      ),
    );
    if (result.error) throw Error(result.error);
    return result;
  }
  return { encode, send, result };
}
export function renderCore(module: WebAssembly.Module) {
  const { Scene: scene, Medium: medium } = layouts;

  const core = instantiate(module);
  const { send } = requests(core);
  let cachedKey: string | undefined;
  let cached: Float32Array;

  function cameraFrame(
    { x, y, zoom }: Pick<View["cam"], "x" | "y" | "zoom">,
    w: number,
    h: number,
    width = w,
    height = h,
  ) {
    const ptr = core.camera_frame(w, h, width, height, x, y, zoom);
    const [halfWidth, halfHeight, panX, panY] = new Float64Array(
      core.memory.buffer,
      ptr,
      4,
    );
    return { halfWidth, halfHeight, x: panX, y: panY };
  }
  return {
    pngTiles(width: number, height: number) {
      const ptr = core.png_tiles(width, height);
      if (!ptr) throw Error("Invalid PNG dimensions");
      const [count] = new Uint32Array(core.memory.buffer, ptr, 1);
      const plan = new Uint32Array(core.memory.buffer, ptr + 4, 8 * count);
      return Array.from({ length: count }, (_, i) => {
        const [x, y, w, h, left, top, cols, rows] = plan.subarray(
          i * 8,
          i * 8 + 8,
        );
        return { x, y, w, h, left, top, cols, rows };
      });
    },
    cameraFrame,
    nextShadowRows: core.next_shadow_rows,
    refinementBatches: core.refinement_batches,
    shadingBudget() {
      let pending: { first: number; end: number; start: number } | undefined;
      return {
        active: false,
        divisions: core.shade_reset(),
        end: core.shade_end,
        beginMsaa: core.shade_msaa,
        begin(first: number, end: number, start: number) {
          pending = { first, end, start };
        },
        finish(now: number) {
          if (!pending) return;
          core.shade_record(pending.first, pending.end, now - pending.start);
          pending = undefined;
        },
      };
    },
    densityLayout(
      low: number[],
      high: number[],
      transmitting: boolean,
      columns: number,
      { singleTool = false, singleMedium = false } = {},
    ) {
      const ptr = core.density_layout(
        high[0] - low[0],
        high[1] - low[1],
        high[2] - low[2],
        transmitting,
        columns,
        singleTool,
      );
      const [x, y, z, pitch, words] = new Float64Array(
        core.memory.buffer,
        ptr,
        5,
      );
      return {
        cells: [x, y, z],
        pitch,
        words,
        needsDye: transmitting && !singleMedium,
      };
    },
    reflectionSize: reflectionFor(core),
    jitter: core.jitter,
    sampleWeight: core.sample_weight,
    fitZoom: zoomFor(core),
    writeCamera(
      u: Float32Array,
      cam: View["cam"],
      low: number[],
      high: number[],
      w: number,
      h: number,
      grid: number,
      columns: number,
      output?: { width: number; height: number },
    ) {
      const { x, y } = cameraFrame(cam, w, h, output?.width, output?.height);
      const ptr = core.camera(
        cam.az,
        cam.el,
        low[0],
        low[1],
        low[2],
        high[0],
        high[1],
        high[2],
        grid,
        columns,
      );
      const data = new Float32Array(core.memory.buffer, ptr, scene.floats);
      u.set(data.subarray(scene.right, scene.pan + 2), scene.right);
      u.set(data.subarray(scene.size + 2, scene.size + 4), scene.size + 2);
      u.set(data.subarray(scene.halfXY, scene.halfXY + 2), scene.halfXY);
      u[scene.columnExtent] = data[scene.columnExtent];
      u[scene.columnStep] = data[scene.columnStep];
      return { x, y };
    },
    unpackLighting(bytes: Uint8Array) {
      const ptr = core.input(bytes.length);
      new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
      const result = core.lighting();
      if (!result) throw Error("Truncated studio lighting.");
      return new Uint8Array(core.memory.buffer, result, bytes.length).slice()
        .buffer;
    },
    materials(data: object) {
      const key = JSON.stringify(data);
      if (key !== cachedKey) {
        const ptr = send<number>({ op: "Materials", ...data });
        cached = new Float32Array(
          core.memory.buffer,
          ptr,
          scene.floats,
        ).slice();
        cachedKey = key;
      }
      return cached;
    },
    colorMixMedium(color: string, clear: number, reference = 0, scatter = 1) {
      const offset = core.medium(
        Number.parseInt(color.slice(1), 16),
        clear,
        reference,
        scatter,
      );
      const data = new Float64Array(core.memory.buffer, offset, medium.floats);
      return {
        absorption: data.slice(medium.absorption, medium.absorption + 3),
        scattering: data.slice(medium.scattering, medium.scattering + 3),
      };
    },
  };
}
