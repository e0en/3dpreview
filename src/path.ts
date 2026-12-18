import {
  defaults,
  settingsError,
  type SliceSettings,
} from "./sliceSettings.ts";
import { prepareSeam, type Station } from "./seam.ts";
import { detectColorMix } from "./material.ts";
import { openBgcode } from "@chestnutlabs/gcode-bgcode";
import { unzipSync } from "fflate";

import {
  Palette,
  physicalTool,
  type Sublayer,
  projectPalette,
  projectSettings,
  plateSettings,
  prusaSettings,
} from "./palette.ts";

const limit = 200 * 1024 ** 2;
const pathLimit = 1024 ** 3;

export function checkFileSize(name: string, size: number) {
  if (size <= limit) return;
  if (!/\.b?gcode$/i.test(name)) throw Error("File exceeds the 200 MiB limit.");
  if (size > pathLimit) throw Error("File exceeds the 1 GiB limit.");
}

export type ReportMemory = (workingBytes: number) => void;

export const stride = 15;
export const chunkSize = 65536;
export type Model = {
  chunks: Float32Array[];
  layers: number[];
  framing?: { el: number; width: number; height: number };
  low: number[];
  high: number[];
  tools: number[];
  colors: string[];
  // Presence enables blending. Full Spectrum projects can keep their own physical colors.
  colorMix?: Record<number, string> | "spectrum";
  sublayers?: [number, Sublayer[]][];
  beadProfile?: [number, number];
  sliceSettings?: SliceSettings;
  repair?: "winding" | "gap" | "vase" | "base";
};
const decode = new TextDecoder();
export async function read(
  bytes: Uint8Array,
  name: string,
  plate?: string,
  progress?: (message: string) => void,
  settings: SliceSettings | (() => Promise<SliceSettings>) = defaults,
  mtl = "",
  report?: ReportMemory,
  parser?: typeof import("./core.ts").parseCore,
) {
  async function slice() {
    const options =
      typeof settings === "function" ? await settings() : settings;
    const error = settingsError(options);
    if (error) throw Error(error);
    progress?.("Preparing model…");
    const { sliceModel } = await import("./slice.ts");
    return {
      model: await sliceModel(bytes, name, options, progress, mtl, report),
    };
  }
  if (/\.(stl|obj|step|stp)$/i.test(name)) return slice();
  let sourceBytes = bytes.byteLength;
  const sourceName = name;
  let metadata: Record<string, string> | undefined;
  let palette = new Palette();
  if (name.toLowerCase().endsWith(".3mf")) {
    const plates: string[] = [];
    unzipSync(bytes, {
      filter: (f) => {
        if (/\.b?gcode$/i.test(f.name)) plates.push(f.name);
        return false;
      },
    });
    if (!plates.length) return slice();
    if (!plate && plates.length > 1) return { plates };
    const path = plate || plates[0];
    const settings = [projectSettings, plateSettings, prusaSettings];
    let total = 0;
    const files = unzipSync(bytes, {
      filter: (f) => {
        if (f.name !== path && !settings.includes(f.name)) return false;
        total += f.originalSize;
        if (total > pathLimit || (f.name !== path && f.originalSize > 2 ** 22))
          throw Error("Plate is too large.");
        return true;
      },
    });
    palette = projectPalette(files, path);
    bytes = files[path];
    sourceBytes += bytes.byteLength;
    name = path;
  }
  if (/\.bgcode$/i.test(name)) {
    report?.(sourceBytes + 2 * bytes.byteLength);
    const { gcode, settings } = await openBgcode(bytes, {
      metadata: true,
      maxOutputBytes: pathLimit,
    }).catch((error) => {
      if (
        error.code === "E_BGCODE_BOMB" &&
        /output exceeds|exceeds the output limit/.test(error.message)
      )
        throw Error("Decoded G-code exceeds 1 GiB.");
      throw error;
    });
    sourceBytes += gcode.byteLength;
    bytes = gcode;
    metadata = settings;
    palette.set(settings.filament_colour);
    palette.set(settings.extruder_colour, true);
  }
  report?.(sourceBytes);
  const model = await (parser ?? parse)(bytes, palette, report, sourceBytes);
  if (metadata)
    model.colorMix = detectColorMix(
      model.tools,
      model.colors,
      sourceName === name ? name : sourceName + " " + name,
      metadata,
    );
  return { model };
}

export type PrintPath = {
  points: [number, number][];
  spiralZ?: number[];
  z: number;
  height: number;
  width: number;
  closed: boolean;
  skin?: boolean;
  tool: number;
};

// The two end rings of an open road follow the desktop sweep.
function cap(p: Station, neighbor: Station, angle: number) {
  const dx = p.x - neighbor.x,
    dy = p.y - neighbor.y;
  const offset = (0.5 * p.w * Math.sin(angle)) / Math.hypot(dx, dy);
  const h = p.h * Math.cos(angle);
  return {
    x: p.x + dx * offset,
    y: p.y + dy * offset,
    z: p.z + 0.5 * (h - p.h),
    w: p.w * Math.cos(angle),
    h,
  };
}

// Desktop sweep_base places a collar between each dome and the next ring.
function collar(p: Station, neighbor: Station) {
  const t = Math.min(
    0.25,
    (0.5 * p.w) / Math.hypot(p.x - neighbor.x, p.y - neighbor.y),
  );
  return {
    x: p.x + t * (neighbor.x - p.x),
    y: p.y + t * (neighbor.y - p.y),
    z: p.z + t * (neighbor.z - p.z),
    w: p.w + t * (neighbor.w - p.w),
    h: p.h + t * (neighbor.h - p.h),
  };
}

// For generated spans, reserve the volume of each half ellipsoid (2/3 of
// its radius times the bead area). Imported G-code already specifies stops.
function reserveEnds(points: Station[]) {
  const end = points.at(-1)!;
  const inset = Math.min(end.s / 3, points[0].w / 3);
  function at(s: number, i: number, step: number) {
    while ((points[i + step].s - s) * step < 0) i += step;
    const a = points[i],
      b = points[i + step],
      t = (s - a.s) / (b.s - a.s);
    return { ...a, s, x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
  }
  const start = at(inset, 0, 1),
    stop = at(end.s - inset, points.length - 1, -1);
  return [
    start,
    ...points.filter((p) => p.s > start.s + 0.0001 && p.s < stop.s - 0.0001),
    stop,
  ];
}

// A moving average across two straight moves traces a quadratic bend.
// Limit its reach to keep adjacent corners separate on short walls.
function* roundedPath(
  points: Station[],
  skin: boolean,
  generated: boolean,
  perimeter: boolean,
) {
  const domes =
    points[0].x !== points.at(-1)!.x || points[0].y !== points.at(-1)!.y;
  if (domes && generated) {
    const inset = reserveEnds(points);
    const longEnough = (a: Station, b: Station) =>
      Math.hypot(a.x - b.x, a.y - b.y) >= 0.0001;
    if (
      longEnough(inset[0], inset[1]) &&
      longEnough(inset.at(-1)!, inset.at(-2)!)
    )
      points = inset;
  }
  const last = points.length - 1;
  if (domes) {
    yield cap(points[0], points[1], (7 * Math.PI) / 16);
    yield cap(points[0], points[1], Math.PI / 4);
  }
  yield points[0];
  if (domes) yield collar(points[0], points[1]);
  for (let i = 1; i < last; i++) {
    const p = points[i];
    const a = points[i - 1],
      b = points[i + 1];
    const ax = a.x - p.x,
      ay = a.y - p.y,
      bx = b.x - p.x,
      by = b.y - p.y;
    const before = Math.hypot(ax, ay),
      after = Math.hypot(bx, by);
    const radius = Math.min(1.25 * p.w, 0.45 * before, 0.45 * after);
    const turn = Math.atan2(Math.abs(ax * by - ay * bx), -ax * bx - ay * by);
    if (
      skin
        ? turn === Math.PI ||
          (turn <= Math.PI / 12 && 0.5 * radius * Math.sin(turn / 2) <= 0.005)
        : !perimeter ||
          turn < Math.PI / 12 ||
          turn > (2 * Math.PI) / 3 ||
          radius < 0.5 * p.w
    ) {
      yield p;
      continue;
    }
    const steps = Math.max(skin ? 2 : 1, Math.ceil(turn / (Math.PI / 12)));
    for (let j = 0; j <= steps; j++) {
      const t = j / steps;
      const u = (radius * (1 - t) ** 2) / before,
        v = (radius * t ** 2) / after;
      const q = t < 0.5 ? a : b;
      const f = (radius * Math.abs(2 * t - 1)) / (t < 0.5 ? before : after);
      yield {
        x: p.x + u * ax + v * bx,
        y: p.y + u * ay + v * by,
        z: p.z + f * (q.z - p.z),
        w: p.w + f * (q.w - p.w),
        h: p.h + f * (q.h - p.h),
      };
    }
  }
  if (domes) yield collar(points[last], points[last - 1]);
  yield points[last];
  if (domes) {
    yield cap(points[last], points[last - 1], Math.PI / 4);
    yield cap(points[last], points[last - 1], (7 * Math.PI) / 16);
  }
}

// Match desktop bead_statistics: sample every 64th ring, including the
// terminal ring of each open extrusion. The median aspect and height are
// independent of the currently visible sublayer.
export function beadProfile(chunks: Float32Array[]): [number, number] {
  const heights: number[] = [],
    aspects: number[] = [];
  let ring = 0;
  function sample(w: number, h: number) {
    if (ring++ % 64 === 0 && h > 0) {
      heights.push(h);
      aspects.push(w / h);
    }
  }
  for (let j = 0; j < chunks.length; j++) {
    const chunk = chunks[j];
    for (let i = 0; i < chunk.length; i += stride) {
      sample(chunk[i + 6], chunk[i + 7]);
      const next =
        i + stride < chunk.length
          ? chunk[i + stride + 12]
          : chunks[j + 1]?.[12];
      if (chunk[i + 12] !== next) sample(chunk[i + 13], chunk[i + 14]);
    }
  }
  function median(a: number[]) {
    a.sort((x, y) => x - y);
    const mid = Math.floor(a.length / 2);
    return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
  }
  const height = median(heights);
  return [height * median(aspects), height];
}

export class NoPrintablePaths extends Error {}

export function parse(
  input: Uint8Array | Iterable<PrintPath>,
  palette = new Palette(),
  report?: ReportMemory,
  sourceBytes = 0,
): Model {
  const chunks: Float32Array[] = [],
    layers: number[] = [],
    tools: number[] = [];
  // Keep the project's physical order even if a tool only prints supports.
  if (palette.sublayers.size && !(input instanceof Uint8Array)) {
    const physical = palette.colors.flatMap((_, i) =>
      palette.sublayers.has(i) ? [] : [i],
    );
    if (physical.length <= 32) tools.push(...physical);
  }
  const low = [Infinity, Infinity, Infinity],
    high = low.map((v) => -v);
  let x = 0,
    y = 0,
    z = 0,
    e = 0,
    w = 0.45,
    h = 0.2,
    tool = 0,
    stack = 0,
    role = 0,
    rel = false,
    relE = false,
    marker = false,
    next = false,
    flush = false,
    wipe = false;
  let run = -1,
    along = 0,
    lastX = NaN,
    lastY = NaN,
    lastZ = NaN,
    lastTool = -1;
  let count = 0,
    buffer = new Float32Array(0),
    level = -Infinity,
    slot = 0;
  let ox = 0,
    oy = 0,
    oz = 0;
  function reportPaths(segments: number) {
    // GPU upload temporarily doubles the storage for the path buffers.
    report?.(
      sourceBytes + 2 * segments * stride * Float32Array.BYTES_PER_ELEMENT,
    );
  }
  function segment(
    a: number,
    b: number,
    c: number,
    u: number,
    v: number,
    d: number,
    startW = w,
    startH = h,
    endW = w,
    endH = h,
  ) {
    if (Math.hypot(u - a, v - b) < 0.0001) return;

    const layerTop = wall.length ? Math.max(wall[0].z, d) : d;
    if (!count || next || (!marker && layerTop > level + 0.5 * h)) {
      layers.push(count);
      level = layerTop;
      next = false;
    }
    if (count % chunkSize === 0) {
      reportPaths(count);
      buffer = new Float32Array(chunkSize * stride);
      chunks.push(buffer);
    }
    if (tools[slot] !== tool) {
      slot = tools.indexOf(tool);
      if (slot < 0) {
        if (tools.length === 32)
          throw Error("Up to 32 filaments are supported.");
        slot = tools.push(tool) - 1;
      }
    }
    const i = (count % chunkSize) * stride;
    const angle = Math.atan2(v - b, u - a);
    // Unwrap each continuous extrusion into millimetres for stable inclusions.
    const joined =
      a === lastX && b === lastY && c === lastZ && lastTool === tool;
    if (!joined) {
      run++;
      along = 0;
    }
    buffer.set(
      [
        a,
        b,
        c,
        u,
        v,
        d,
        startW,
        startH,
        slot + role * 32 + stack * 512,
        angle,
        angle,
        along,
        run,
        endW,
        endH,
      ],
      i,
    );
    along += Math.hypot(u - a, v - b, d - c);
    lastX = u;
    lastY = v;
    lastZ = d;
    lastTool = tool;
    if (joined) {
      const prior = i ? buffer : chunks[chunks.length - 2];
      const j = (i || prior.length) - stride + 10;
      // Adjacent sweeps share an identical ring, including across chunk boundaries.
      buffer[i + 9] = prior[j] = bisector(prior[j], angle);
      buffer[i + 6] = prior[j + 3];
      buffer[i + 7] = prior[j + 4];
    }
    low[0] = Math.min(low[0], a, u);
    low[1] = Math.min(low[1], b, v);
    low[2] = Math.min(low[2], c - startH, d - endH);
    high[0] = Math.max(high[0], a, u);
    high[1] = Math.max(high[1], b, v);
    high[2] = Math.max(high[2], c, d);
    count++;
    layers[layers.length - 1] = count;
  }
  function bisector(incoming: number, outgoing: number) {
    const turn = outgoing - incoming;
    if (Math.cos(turn) < -0.999999) return outgoing;
    return outgoing - 0.5 * Math.atan2(Math.sin(turn), Math.cos(turn));
  }
  let stopped = false,
    spiral = false,
    skin = false,
    perimeter = false;
  let wall: Station[] = [];
  function extrude(
    a: number,
    b: number,
    c: number,
    u: number,
    v: number,
    d: number,
  ) {
    if (spiral) return segment(a, b, c, u, v, d);
    const len = Math.hypot(u - a, v - b);
    if (len < 0.0001) return;
    if (
      wall.length &&
      (wall.at(-1)!.x !== a || wall.at(-1)!.y !== b || wall.at(-1)!.z !== c)
    )
      finish();
    if (!wall.length) wall.push({ x: a, y: b, z: c, w, h, s: 0 });
    if (wall.length % chunkSize === 0) reportPaths(count + wall.length);
    wall.push({ x: u, y: v, z: d, w, h, s: wall.at(-1)!.s + len });
  }
  function finish() {
    stopped = false;
    if (!wall.length) {
      lastTool = -1;
      return;
    }
    const closed = perimeter ? prepareSeam(wall) : undefined;
    const first = count;
    let a: Omit<Station, "s"> | undefined;
    for (const b of roundedPath(
      closed ?? wall,
      skin,
      !(input instanceof Uint8Array),
      perimeter,
    )) {
      if (a) segment(a.x, a.y, a.z, b.x, b.y, b.z, a.w, a.h, b.w, b.h);
      a = b;
    }
    if (closed) {
      const begin = chunks[Math.floor(first / chunkSize)],
        end = chunks[Math.floor((count - 1) / chunkSize)];
      const l = (first % chunkSize) * stride + 9,
        r = ((count - 1) % chunkSize) * stride + 10;
      begin[l] = end[r] = bisector(end[r], begin[l]);
    }
    wall = [];
    lastTool = -1;
  }
  function line(raw: string) {
    const s = raw.trim();
    if (!s) return;
    if (s.startsWith(";")) {
      if (/^;\s*(LAYER_CHANGE|CHANGE_LAYER|LAYER:)/i.test(s)) {
        finish();
        marker = next = true;
      } else if (/^;\s*(WIDTH|LINE_WIDTH):/i.test(s)) w = dimension(s, w);
      else if (/^;\s*(HEIGHT|LAYER_HEIGHT):/i.test(s)) h = dimension(s, h);
      else if (/^;\s*(FEATURE|TYPE):/i.test(s)) {
        finish();
        skin =
          /solid infill|top surface|bottom surface|top skin|bottom skin/i.test(
            s,
          );
        perimeter =
          /perimeter|(?:inner|outer|overhang) wall|wall-(?:inner|outer)/i.test(
            s,
          );
        role = /support/i.test(s)
          ? 1
          : /tower/i.test(s)
            ? 2
            : /skirt|brim/i.test(s)
              ? 4
              : /custom|flush/i.test(s)
                ? 8
                : 0;
      } else if (/^;\s*V?FLUSH_START/.test(s)) flush = true;
      else if (/^;\s*V?FLUSH_END/.test(s)) flush = false;
      else if (/^;\s*V?WIPE_START/.test(s)) wipe = true;
      else if (/^;\s*V?WIPE_END/.test(s)) {
        finish();
        wipe = false;
      } else palette.comment(s);
      return;
    }
    const cmd = s
      .split(";", 1)[0]
      .toUpperCase()
      .replace(/^N\d+\s*/, "")
      .trimEnd();
    const change = cmd.match(
      /^(?:T|M1020\s+S|M621\s+S|MMU_CHANGE_TOOL\s+TOOL=|ACTIVATE_EXTRUDER\s+EXTRUDER=EXTRUDER)(\d+)A?(?=\s|\*|$)/,
    );
    if (
      change ||
      cmd === "ACTIVATE_EXTRUDER EXTRUDER=EXTRUDER" ||
      cmd === "T-1"
    ) {
      const n = change ? Number(change[1]) : cmd === "T-1" ? -1 : 0;
      finish();
      tool = n < 255 ? n : -1;
      lastTool = -1;
      return;
    }
    const op = cmd.match(/^[GMT]\d+/)?.[0];
    if (!op) return;
    if (op === "G90" || op === "G91") {
      rel = op === "G91";
      return;
    }
    if (op === "M82" || op === "M83") {
      relE = op === "M83";
      return;
    }
    if (!["G0", "G1", "G2", "G3", "G92"].includes(op)) return;
    let X = x,
      Y = y,
      Z = z,
      E = e,
      I = 0,
      J = 0,
      R = 0;
    const re = /([XYZEIJR])\s*([+-]?(?:\d+\.?\d*|\.\d+))/g;
    let m;
    while ((m = re.exec(cmd))) {
      const n = +m[2];
      if (!Number.isFinite(n) || Math.abs(n) > 1e9)
        throw Error("Invalid coordinate.");
      if (op === "G92") {
        if (m[1] === "E") E = n;
        if (m[1] === "X") ox = x - n;
        if (m[1] === "Y") oy = y - n;
        if (m[1] === "Z") oz = z - n;
        continue;
      }
      switch (m[1]) {
        case "X":
          X = (rel ? x : ox) + n;
          break;
        case "Y":
          Y = (rel ? y : oy) + n;
          break;
        case "Z":
          Z = (rel ? z : oz) + n;
          break;
        case "E":
          E = (relE ? e : 0) + n;
          break;
        case "I":
          I = n;
          break;
        case "J":
          J = n;
          break;
        case "R":
          R = n;
      }
    }
    if (tool >= 0 && E > e && op !== "G92" && !flush && !wipe && role !== 8) {
      if (stopped) finish();
      if (op === "G2" || op === "G3") {
        const sign = op === "G2" ? -1 : 1,
          dx = X - x,
          dy = Y - y;
        if (R) {
          const k =
            sign *
            Math.sign(R) *
            Math.sqrt(Math.max(0, (R * R) / (dx * dx + dy * dy) - 0.25));
          I = dx / 2 - k * dy;
          J = dy / 2 + k * dx;
        }
        const radius = Math.hypot(I, J);
        if (!radius || !Number.isFinite(radius)) throw Error("Invalid arc.");
        const start = Math.atan2(-J, -I);
        let sweep = Math.atan2(dy - J, dx - I) - start;
        if (sweep * sign <= 0) sweep += sign * 2 * Math.PI;
        const steps = Math.min(
          4096,
          Math.ceil(Math.abs(sweep) * Math.sqrt(radius / 0.16)),
        );
        let a = x,
          b = y,
          c = z;
        for (let i = 1; i <= steps; i++) {
          const angle = start + (sweep * i) / steps;
          const u = i === steps ? X : x + I + radius * Math.cos(angle),
            v = i === steps ? Y : y + J + radius * Math.sin(angle),
            d = z + ((Z - z) * i) / steps;
          extrude(a, b, c, u, v, d);
          a = u;
          b = v;
          c = d;
        }
      } else extrude(x, y, z, X, Y, Z);
    } else if (X !== x || Y !== y || Z !== z || op === "G92") finish();
    else if (E !== e) stopped = true;
    x = X;
    y = Y;
    z = Z;
    e = E;
  }
  if (!(input instanceof Uint8Array)) {
    marker = true;
    let layerZ = -Infinity;
    for (const {
      points,
      spiralZ,
      z,
      height,
      width,
      closed,
      skin: isSkin = false,
      tool: active,
    } of input) {
      const parts = palette.sublayers.get(active);
      // Bits 0–4 select a physical slot, 5–8 hold feature flags, and the
      // upper bits select optical coefficients without changing the tool.
      stack = parts ? active + 1 : 0;
      w = width;
      spiral = !!spiralZ;
      perimeter = closed;
      skin = isSkin;
      if (z !== layerZ) {
        next = true;
        layerZ = z;
      }
      let top = z - height;
      for (let part = 0; part < (parts?.length ?? 1); part++) {
        tool = parts?.[part].tool ?? physicalTool(palette.mixes, active, z);
        h = height * (parts?.[part].ratio ?? 1);
        top = !parts || part === parts.length - 1 ? z : top + h;
        for (let i = 1; i < points.length + Number(closed); i++) {
          const a = points[i - 1],
            b = points[i % points.length];
          extrude(
            a[0],
            a[1],
            spiralZ?.[i - 1] ?? top,
            b[0],
            b[1],
            spiralZ?.[i] ?? top,
          );
        }
        if (!spiralZ) finish();
      }
    }
    if (!count)
      throw new NoPrintablePaths(
        "No printable paths. The model may be too thin.",
      );
  } else {
    const bytes = input;
    // Bound the decoded text and line list independently of the file size.
    let carry = "";
    for (let i = 0; i < bytes.length; i += 65536) {
      const parts = (carry + decode.decode(bytes.subarray(i, i + 65536))).split(
        "\n",
      );
      carry = parts.pop()!;
      if (carry.length > 1048576) throw Error("G-code line too long.");
      for (const p of parts) line(p);
    }
    line(carry);
  }
  finish();
  if (!count)
    throw Error("No extrusion paths found. Choose a sliced G-code file.");
  reportPaths(count);
  if (count % chunkSize)
    chunks[chunks.length - 1] = buffer.slice(0, (count % chunkSize) * stride);
  return {
    chunks,
    layers,
    low,
    high,
    tools,
    colors: palette.resolve(),
    ...(palette.sublayers.size &&
      !(input instanceof Uint8Array) && {
        beadProfile: beadProfile(chunks),
        sublayers: [...palette.sublayers],
        colorMix: {},
      }),
  };
}
function dimension(s: string, fallback: number) {
  const n = parseFloat(s.split(":")[1]);
  return n > 0 && n <= 20 ? n : fallback;
}
export function rotationBounds(
  { low, high, chunks }: Model,
  lookInside = false,
) {
  const [cx, cy, cz] = low.map((v, i) => (high[i] + v) / 2);
  const flat =
    high[2] - low[2] < 0.35 * Math.max(high[0] - low[0], high[1] - low[1]);
  const el = flat || lookInside ? 38 : 22;
  const angle = (el * Math.PI) / 180;
  const sin = Math.sin(angle),
    cos = Math.cos(angle);
  // Each endpoint sweeps a circle. Include the bead width and both layer faces.
  let width = 0,
    height = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += stride) {
      for (let end = 0; end < 2; end++) {
        const p = i + 3 * end,
          section = i + (end ? 13 : 6);
        const x = chunk[p] - cx,
          y = chunk[p + 1] - cy,
          z = chunk[p + 2] - cz;
        const radius = Math.sqrt(x * x + y * y) + chunk[section] / 2;
        const vertical = Math.max(
          Math.abs(z),
          Math.abs(z - chunk[section + 1]),
        );
        width = Math.max(width, 2 * radius);
        height = Math.max(height, 2 * (vertical * cos + radius * sin));
      }
    }
  }
  return { el, width, height };
}
