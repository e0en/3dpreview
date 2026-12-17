import { parseObj } from "./obj.ts";
import type { Manifold, ManifoldToplevel, Mat4, Mesh } from "manifold-3d";
import { SaxesParser } from "saxes";
import { unzipSync } from "fflate";
import occtUrl from "occt-import-js/dist/occt-import-js.wasm?url";
import { Matrix4, Vector3 } from "three";
import { surfacePaint, type Surface, type Paint } from "./paint.ts";
import {
  Palette,
  projectPalette,
  projectSettings,
  prusaSettings,
  spectrumSettings,
} from "./palette.ts";
import type { Model } from "./path.ts";

const unpacked3MFLimit = 400 * 1024 ** 2;
const maxFaces = 4_000_000;
const tooLarge = "Model exceeds 4 million triangles.";
const invalid = "Cannot slice this mesh. Check for open or overlapping faces.";

// Some indexed 3MF exports omit a sliver smaller than one layer. Only
// close a single triangular boundary, then let Manifold recheck the solid.
function patchSliver(
  vertices: Float32Array,
  faces: Uint32Array,
  transform: Matrix4,
) {
  const count = vertices.length / 3;
  const boundary = new Set<number>();
  for (let i = 0; i < faces.length; i++) {
    const a = faces[i],
      b = faces[i % 3 === 2 ? i - 2 : i + 1];
    if (!boundary.delete(b * count + a)) boundary.add(a * count + b);
  }
  if (boundary.size !== 3) return;
  const [edge] = boundary,
    a = Math.floor(edge / count),
    b = edge % count;
  const next = [...boundary].find((e) => Math.floor(e / count) === b);
  if (next === undefined) return;
  const c = next % count;
  if (!boundary.has(c * count + a)) return;
  const vertex = (i: number) =>
    new Vector3().fromArray(vertices, i * 3).applyMatrix4(transform);
  for (const e of boundary) {
    if (vertex(Math.floor(e / count)).distanceTo(vertex(e % count)) > 0.2)
      return;
  }
  const patched = new Uint32Array(faces.length + 3);
  patched.set(faces);
  patched.set([c, b, a], faces.length);
  return patched;
}

// Some STLs have a tangled flat base with collapsed triangles. Remove
// only faces within the minimum layer height and retain their projected area.
function stripDamagedBase(positions: Float32Array, vertex: Uint32Array) {
  let bottom = Infinity;
  for (let i = 2; i < positions.length; i += 3)
    bottom = Math.min(bottom, positions[i]);
  const limit = bottom + 0.05;
  let collapsed = false,
    area = 0,
    length = 0;
  for (let i = 0; i < vertex.length; i += 3) {
    const a = vertex[i] * 3,
      b = vertex[i + 1] * 3,
      c = vertex[i + 2] * 3;
    if (
      Math.max(positions[a + 2], positions[b + 2], positions[c + 2]) > limit
    ) {
      vertex[length++] = vertex[i];
      vertex[length++] = vertex[i + 1];
      vertex[length++] = vertex[i + 2];
      continue;
    }
    collapsed ||= a === b || b === c || c === a;
    area +=
      ((positions[c] - positions[a]) * (positions[b + 1] - positions[a + 1]) -
        (positions[b] - positions[a]) * (positions[c + 1] - positions[a + 1])) /
      2;
  }
  if (!collapsed || !length || area <= 0) throw Error(invalid);
  return { vertex: vertex.subarray(0, length), bottom, limit, area };
}

// Open vase shells and damaged bases both need planar caps for slicing.
// Only accept a complete rim at each open end, never a tear in the side.
function capRims(
  api: ManifoldToplevel,
  positions: Float32Array,
  vertex: Uint32Array,
  neighbours: Int32Array,
  spiralVase: boolean,
  base?: ReturnType<typeof stripDamagedBase>,
) {
  let bottom = Infinity,
    top = -Infinity;
  for (let i = 2; i < positions.length; i += 3) {
    bottom = Math.min(bottom, positions[i]);
    top = Math.max(top, positions[i]);
  }
  const rims = new Map<number, Map<number, number>>();
  for (let i = 0; i < vertex.length; i++) {
    if (neighbours[i]) continue;
    const a = vertex[i],
      b = vertex[i % 3 === 2 ? i - 2 : i + 1];
    if (base) {
      if (
        positions[3 * a + 2] > base.limit ||
        positions[3 * b + 2] > base.limit
      )
        throw Error(invalid);
      positions[3 * a + 2] = positions[3 * b + 2] = base.bottom;
    }
    const z = positions[3 * a + 2];
    if ((z !== bottom && z !== top) || positions[3 * b + 2] !== z)
      throw Error(invalid);
    const rim = rims.get(z) ?? new Map<number, number>();
    if (rim.has(b)) throw Error(invalid);
    rim.set(b, a);
    rims.set(z, rim);
  }
  // A partial lid is a damaged solid, not an open end.
  for (let i = 0; i < vertex.length; i += 3) {
    const z = positions[3 * vertex[i] + 2];
    if (
      rims.has(z) &&
      positions[3 * vertex[i + 1] + 2] === z &&
      positions[3 * vertex[i + 2] + 2] === z
    )
      throw Error(invalid);
  }
  let count = vertex.length;
  for (const rim of rims.values()) count += 3 * (rim.size - 2);
  if (count > 3 * maxFaces) throw Error(tooLarge);
  const faces = new Uint32Array(count);
  faces.set(vertex);
  let offset = vertex.length;
  for (const [z, rim] of rims) {
    const ids: number[] = [];
    const start = rim.keys().next().value!;
    let id = start;
    do {
      const next = rim.get(id);
      if (next === undefined) throw Error(invalid);
      ids.push(id);
      rim.delete(id);
      id = next;
    } while (id !== start);
    if (rim.size || ids.length < 3) throw Error(invalid);
    if (!base && !spiralVase)
      throw Error(
        "Open-ended mesh. Enable Spiral vase in Slice settings to preview it.",
      );
    if (z === bottom) ids.reverse();
    const loop = ids.map((i): [number, number] => [
      positions[i * 3],
      positions[i * 3 + 1],
    ]);
    if (base) {
      // A partial floor or missing region must not become a new solid base.
      const area = loop.reduce((sum, [x, y], i) => {
        const [u, v] = loop[(i + 1) % loop.length];
        return sum + (x * v - y * u) / 2;
      }, 0);
      if (Math.abs(area - base.area) > area * 0.01) throw Error(invalid);
    }
    const triangles = api.triangulate([loop]);
    if (triangles.length !== ids.length - 2) throw Error(invalid);
    for (const [a, b, c] of triangles) {
      faces[offset++] = ids[a];
      faces[offset++] = ids[z === bottom ? c : b];
      faces[offset++] = ids[z === bottom ? b : c];
    }
  }
  return new api.Mesh({
    numProp: 3,
    vertProperties: positions,
    triVerts: faces,
  });
}

// Match shared edges after welding coincident vertices.
function repairMesh(
  api: ManifoldToplevel,
  mesh: Mesh,
  spiralVase: boolean,
  stl: boolean,
): { mesh: Mesh; repair: "base" | "vase" } | undefined {
  const { triVerts, mergeFromVert, mergeToVert } = mesh;
  const welded = Uint32Array.from(
    { length: mesh.vertProperties.length / 3 },
    (_, i) => i,
  );
  for (let i = 0; i < mergeFromVert.length; i++)
    welded[mergeFromVert[i]] = mergeToVert[i];
  const indices = triVerts.map((i) => welded[i]);
  const base =
    stl && indices.some((a, i) => a === indices[i % 3 === 2 ? i - 2 : i + 1])
      ? stripDamagedBase(mesh.vertProperties, indices)
      : undefined;
  const vertex = base?.vertex ?? indices;
  const count = vertex.length;
  const vertexCount = welded.length;

  // Each edge must have exactly two faces. A negative neighbour means
  // the faces traverse the edge in the same direction and one must flip.
  const edges = new Map<number, number>();
  const neighbours = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const a = vertex[i],
      b = vertex[i % 3 === 2 ? i - 2 : i + 1];
    if (a === b) throw Error(invalid);
    const key = Math.min(a, b) * vertexCount + Math.max(a, b);
    const other = edges.get(key);
    if (other === undefined) {
      edges.set(key, i);
    } else {
      if (other < 0) throw Error(invalid);
      edges.set(key, -1);
      const sign = vertex[other] === a ? -1 : 1;
      neighbours[i] = sign * (Math.floor(other / 3) + 1);
      neighbours[other] = sign * (Math.floor(i / 3) + 1);
    }
  }
  if (neighbours.includes(0))
    return {
      mesh: capRims(
        api,
        mesh.vertProperties,
        vertex,
        neighbours,
        spiralVase,
        base,
      ),
      repair: base ? "base" : "vase",
    };
  if (base) throw Error(invalid);

  // Keep the majority orientation of each shell, including inner cavities.
  const direction = new Int8Array(count / 3);
  const queue = new Uint32Array(direction.length);
  for (let start = 0; start < direction.length; start++) {
    if (direction[start]) continue;
    queue[0] = start;
    direction[start] = 1;
    let size = 1,
      balance = 0;
    for (let j = 0; j < size; j++) {
      const face = queue[j];
      balance += direction[face];
      for (let i = face * 3; i < face * 3 + 3; i++) {
        const link = neighbours[i],
          next = Math.abs(link) - 1;
        const expected = link < 0 ? -direction[face] : direction[face];
        if (!direction[next]) {
          direction[next] = expected;
          queue[size++] = next;
        } else if (direction[next] !== expected) throw Error(invalid);
      }
    }
    if (!balance) throw Error(invalid);
    for (const face of queue.subarray(0, size)) {
      if (direction[face] * balance > 0) continue;
      const i = face * 3;
      [triVerts[i], triVerts[i + 1]] = [triVerts[i + 1], triVerts[i]];
    }
  }
}

function mesh(
  api: ManifoldToplevel,
  vertices: ArrayLike<number>,
  {
    faces,
    transform,
    spiralVase = false,
    repair = !faces,
  }: {
    repair?: boolean;
    faces?: number[];
    transform?: Matrix4;
    spiralVase?: boolean;
  },
): { body: Manifold; repair?: Model["repair"] } {
  const count = faces ? faces.length / 3 : vertices.length / 9;
  if (!count || !Number.isInteger(count)) throw Error(invalid);
  if (count > maxFaces) throw Error(tooLarge);
  const vertProperties =
    vertices instanceof Float32Array ? vertices : new Float32Array(vertices);
  if (
    !vertProperties.every(Number.isFinite) ||
    faces?.some(
      (i) => !Number.isInteger(i) || i < 0 || i >= vertices.length / 3,
    )
  )
    throw Error(invalid);
  const triVerts = faces
    ? new Uint32Array(faces)
    : new Uint32Array(count * 3).map((_, i) => i);
  const data = new api.Mesh({ numProp: 3, vertProperties, triVerts });
  const merged = data.merge();
  try {
    return { body: new api.Manifold(merged) };
  } catch (error) {
    if (
      repair &&
      error instanceof api.ManifoldError &&
      error.code === "NotManifold"
    ) {
      const capped = repairMesh(api, merged, spiralVase, !faces);
      if (capped)
        return { body: new api.Manifold(capped.mesh), repair: capped.repair };
      return { body: new api.Manifold(merged), repair: "winding" };
    }
    const patched =
      transform &&
      count % 2 === 1 &&
      patchSliver(vertProperties, triVerts, transform);
    if (patched)
      return {
        body: new api.Manifold(
          new api.Mesh({ numProp: 3, vertProperties, triVerts: patched }),
        ),
        repair: "gap",
      };
    throw Error(invalid);
  }
}

function stl(api: ManifoldToplevel, bytes: Uint8Array, spiralVase: boolean) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.length >= 84 ? view.getUint32(80, true) : 0;
  if (count && 84 + 50 * count <= bytes.length) {
    if (count > maxFaces) throw Error(tooLarge);
    const vertices = new Float32Array(count * 9);
    for (let i = 0; i < count; i++)
      for (let j = 0; j < 9; j++)
        vertices[i * 9 + j] = view.getFloat32(96 + i * 50 + j * 4, true);
    return mesh(api, vertices, { spiralVase });
  }
  const vertices: number[] = [];
  const text = new TextDecoder().decode(bytes);
  for (const [, x, y, z] of text.matchAll(
    /\bvertex\s+(\S+)\s+(\S+)\s+(\S+)/gi,
  )) {
    if (vertices.length >= maxFaces * 9) throw Error(tooLarge);
    vertices.push(+x, +y, +z);
  }
  return mesh(api, vertices, { spiralVase });
}

type Instance = { key: string; transform?: Mat4 };

type Part = Omit<Surface, "transform"> & {
  components: Instance[];
  tool?: number;
  id: string;
};
type FuzzySkin = {
  mode: "external" | "all";
  spacing: number;
  thickness: number;
};
export type Volume = {
  body: Manifold;
  tool: number;
  paint?: Paint;
  fuzzy?: FuzzySkin;
};

function fuzzySkin(settings: Record<string, string>): FuzzySkin | undefined {
  const mode = settings.fuzzy_skin;
  if (mode !== "external" && mode !== "all") return;
  const spacing = Number(settings.fuzzy_skin_point_dist ?? 0.8);
  const thickness = Number(settings.fuzzy_skin_thickness ?? 0.3);
  if (spacing >= 0.01 && spacing <= 10 && thickness >= 0.01 && thickness <= 10)
    return { mode, spacing, thickness };
}

const modelSettings = [
  "Metadata/Slic3r_PE_model.config",
  "Metadata/model_settings.config",
];

function assignments(files: Record<string, Uint8Array>) {
  const defaults: Record<string, string> = {};
  const overrides = new Map<string, Record<string, string>>();
  const fuzzyKey = /^fuzzy_skin(?:_point_dist|_thickness)?$/;
  if (files[prusaSettings]) {
    for (const line of new TextDecoder()
      .decode(files[prusaSettings])
      .split("\n")) {
      const [key, value] = line.replace(/^;\s*/, "").split("=");
      if (fuzzyKey.test(key.trim()) && value)
        defaults[key.trim()] = value.trim();
    }
  }
  const tools = new Map<string, number>();
  const ranges = new Map<
    string,
    { start: number; end: number; tool: number }[]
  >();
  for (const path of modelSettings) {
    if (!files[path]) continue;
    const parser = new SaxesParser();
    let object = "",
      part = "",
      range: number[] | undefined;
    parser.on("opentag", ({ name, attributes: a }) => {
      if (name === "object") object = a.id;
      if (name === "part") part = a.id;
      if (name === "volume") range = [+a.firstid, +a.lastid + 1];
      if (name !== "metadata") return;
      if (a.type === "object" && fuzzyKey.test(a.key)) {
        const settings = overrides.get(object) ?? {};
        settings[a.key] = a.value;
        overrides.set(object, settings);
      }
      if (a.key !== "extruder") return;
      const tool = Number(a.value) - 1;
      if (!Number.isInteger(tool) || tool < 0 || tool >= 255) return;
      if (range) {
        const list = ranges.get(object) ?? [];
        list.push({ start: range[0], end: range[1], tool });
        ranges.set(object, list);
      } else tools.set(part ? object + "/" + part : object, tool);
    });
    parser.on("closetag", ({ name }) => {
      if (name === "volume") range = undefined;
      if (name === "part") part = "";
    });
    parser.write(new TextDecoder().decode(files[path])).close();
  }
  return { tools, ranges, defaults, overrides };
}

function threeMF(api: ManifoldToplevel, bytes: Uint8Array) {
  let total = 0;
  const files = unzipSync(bytes, {
    filter: (f) => {
      if (!/\.model$/i.test(f.name)) {
        if (
          ![
            projectSettings,
            prusaSettings,
            spectrumSettings,
            ...modelSettings,
          ].includes(f.name)
        )
          return false;
        if (f.originalSize > 2 ** 22) throw Error("3MF settings too large.");
      }
      total += f.originalSize;
      if (total > unpacked3MFLimit)
        throw Error("Unpacked 3MF exceeds 400 MiB.");
      return true;
    },
  });
  const palette = projectPalette(files);
  const { tools, ranges, defaults, overrides } = assignments(files);
  const parts = new Map<string, Part>();
  const build: Instance[] = [];
  const units = new Map(
    Object.entries({
      micron: 0.001,
      millimeter: 1,
      centimeter: 10,
      inch: 25.4,
      foot: 304.8,
      meter: 1000,
    }),
  );
  let scale = 1,
    vertices = 0,
    faces = 0;
  for (const [file, data] of Object.entries(files)) {
    if (!/\.model$/i.test(file)) continue;
    let part: Part | undefined;
    let group = "",
      index = 0;
    const materials = new Map<string, number>();
    const path = "/" + file.replace(/^\//, "");
    const parser = new SaxesParser();
    let versionTag = false;
    let paintEncoding: Surface["paintEncoding"] =
      files[projectSettings] && palette.colors.length >= 18
        ? "bambu"
        : undefined;
    parser.on("text", (value) => {
      if (versionTag && Number(value) >= 2) paintEncoding = "prusa-v2";
    });
    parser.on("closetag", () => {
      versionTag = false;
    });
    parser.on("opentag", ({ name, attributes: a }) => {
      switch (name.split(":").pop()) {
        case "metadata":
          versionTag = a.name === "slic3rpe:MmPaintingVersion";
          break;
        case "model":
          if (a.unit) scale = units.get(a.unit) ?? NaN;
          break;
        case "basematerials":
        case "colorgroup":
          group = a.id;
          index = 0;
          break;
        case "base":
        case "color": {
          const slot = materials.size;
          if (slot >= 255) throw Error("Too many 3MF materials.");
          materials.set(group + "/" + index++, slot);
          if (!palette.colors[slot])
            palette.color(slot, a.displaycolor || a.color);
          break;
        }
        case "object":
          part = {
            id: a.id,
            vertices: [],
            faces: [],
            components: [],
            paint: [],
            paintEncoding,
            tool: materials.get(a.pid + "/" + a.pindex),
          };
          parts.set(path + "#" + a.id, part);
          break;
        case "vertex":
          if (++vertices > 3 * maxFaces) throw Error(tooLarge);
          part?.vertices.push(+a.x, +a.y, +a.z);
          break;
        case "triangle":
          if (++faces > maxFaces) throw Error(tooLarge);
          if (part) {
            const paint =
              a["slic3rpe:mmu_segmentation"] ||
              a.paint_color ||
              materials.get(a.pid + "/" + a.p1);
            if (paint !== undefined) part.paint[part.faces.length / 3] = paint;
            part.faces.push(+a.v1, +a.v2, +a.v3);
          }
          break;
        case "item":
        case "component": {
          if (a.printable === "0" || a.printable === "false") break;
          const target = a["p:path"] || path;
          const ref: Instance = { key: target + "#" + a.objectid };
          if (a.transform) {
            const t = a.transform.trim().split(/\s+/).map(Number);
            if (t.length !== 12 || !t.every(Number.isFinite))
              throw Error("Invalid 3MF transform.");
            ref.transform = [
              t[0],
              t[1],
              t[2],
              0,
              t[3],
              t[4],
              t[5],
              0,
              t[6],
              t[7],
              t[8],
              0,
              t[9],
              t[10],
              t[11],
              1,
            ];
          }
          if (name.endsWith("item")) build.push(ref);
          else part?.components.push(ref);
        }
      }
    });
    const decoder = new TextDecoder();
    const chunkSize = 1024 ** 2;
    for (let i = 0; i < data.length; i += chunkSize) {
      parser.write(
        decoder.decode(data.subarray(i, i + chunkSize), { stream: true }),
      );
    }
    parser.write(decoder.decode()).close();
  }
  let repair: Model["repair"];
  let instances = 0,
    expanded = 0;
  // Objects sharing a tool can have different wall textures.
  const groups = new Map<
    string,
    { tool: number; fuzzy?: FuzzySkin; solids: Manifold[]; surfaces: Surface[] }
  >();
  function place(
    { key, transform }: Instance,
    parent: Matrix4,
    parentId = "",
    inherited?: number,
    depth = 0,
    fuzzy?: FuzzySkin,
  ) {
    const part = parts.get(key);
    if (!part || depth > 64 || ++instances > 10000)
      throw Error("Invalid or too complex 3MF assembly.");
    const matrix = transform
      ? parent.clone().multiply(new Matrix4().fromArray(transform))
      : parent;
    const tool =
      tools.get(parentId + "/" + part.id) ??
      (!parentId ? tools.get(part.id) : undefined) ??
      part.tool ??
      inherited ??
      0;
    if (!parentId)
      fuzzy = fuzzySkin({ ...defaults, ...overrides.get(part.id) });
    if (part.components.length) {
      for (const child of part.components)
        place(child, matrix, part.id, tool, depth + 1, fuzzy);
      return;
    }
    const { vertices, faces, paint, paintEncoding } = part;
    if ((expanded += faces.length / 3) > maxFaces) throw Error(tooLarge);
    function add(slot: number, start: number, end: number) {
      if (end === start) return;
      const groupKey = JSON.stringify([slot, fuzzy]);
      const group = groups.get(groupKey) ?? {
        tool: slot,
        fuzzy,
        solids: [],
        surfaces: [],
      };
      const indices =
        start === 0 && end === faces.length / 3
          ? faces
          : faces.slice(start * 3, end * 3);
      const partMesh = mesh(api, vertices, {
        faces: indices,
        transform: matrix,
      });
      repair ??= partMesh.repair;
      group.solids.push(partMesh.body.transform(matrix.toArray() as Mat4));
      group.surfaces.push({
        vertices,
        faces: indices,
        paint: paint.slice(start, end),
        paintEncoding,
        transform: matrix,
      });
      groups.set(groupKey, group);
    }
    let start = 0;
    for (const range of ranges.get(part.id) ?? []) {
      if (
        !Number.isInteger(range.start) ||
        !Number.isInteger(range.end) ||
        range.start < start ||
        range.end <= range.start ||
        range.end > faces.length / 3
      )
        throw Error("Invalid 3MF volume.");
      add(tool, start, range.start);
      add(range.tool, range.start, range.end);
      start = range.end;
    }
    add(tool, start, faces.length / 3);
  }
  if (!build.length || !Number.isFinite(scale))
    throw Error("No printable 3MF model found.");
  const root = new Matrix4().makeScale(scale, scale, scale);
  for (const item of build) place(item, root);
  const volumes: Volume[] = [];
  for (const { tool, fuzzy, solids, surfaces } of groups.values()) {
    volumes.push({
      tool,
      fuzzy,
      body: api.Manifold.union(solids),
      paint: surfacePaint(surfaces, tool),
    });
  }
  return { palette, volumes, repair };
}

export async function solid(
  api: ManifoldToplevel,
  bytes: Uint8Array,
  name: string,
  spiralVase: boolean,
  mtl: string,
) {
  const single = (body: Manifold, repair?: Model["repair"]) => ({
    repair,
    palette: new Palette(),
    volumes: [{ body, tool: 0 }],
  });
  if (/\.obj$/i.test(name)) {
    const { vertices, faces, palette, paint } = parseObj(bytes, mtl, maxFaces);
    const { body, repair } = mesh(api, vertices, {
      faces,
      spiralVase,
      repair: true,
    });
    return { repair, palette, volumes: [{ body, tool: 0, paint }] };
  }
  if (/\.stl$/i.test(name)) {
    const { body, repair } = stl(api, bytes, spiralVase);
    return single(body, repair);
  }
  if (/\.3mf$/i.test(name)) return threeMF(api, bytes);
  const { default: init } = await import("occt-import-js");
  const occt = await init({ locateFile: () => occtUrl });
  const result = occt.ReadStepFile(bytes, {
    linearUnit: "millimeter",
    linearDeflectionType: "absolute_value",
    linearDeflection: 0.03,
    angularDeflection: 0.3,
  });
  if (!result.success || !result.meshes.length)
    throw Error("No solids found in STEP file.");
  if (
    result.meshes.reduce((n, m) => n + m.index.array.length / 3, 0) > maxFaces
  )
    throw Error(tooLarge);
  return single(
    api.Manifold.union(
      result.meshes.map(
        (m) =>
          mesh(api, m.attributes.position.array, { faces: m.index.array }).body,
      ),
    ),
  );
}
