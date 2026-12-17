import { BufferAttribute, BufferGeometry, Matrix4, Vector3 } from "three";
import { MeshBVH } from "three-mesh-bvh";
import type { PrintPath } from "./path.ts";

type Triangle = [Vector3, Vector3, Vector3];
function mid(a: Vector3, b: Vector3) {
  return a.clone().lerp(b, 0.5);
}

// Prusa and Bambu store a subdivision tree from right to left, last child first.
function decodePaint(
  code: string,
  triangle: Triangle,
  encoding: Surface["paintEncoding"],
  emit: (face: Triangle, tool?: number) => void,
) {
  const invalid = "Invalid 3MF paint data.";
  if (!/^[0-9A-F]+$/i.test(code)) throw Error(invalid);
  let pos = code.length;
  function nibble() {
    if (!pos) throw Error(invalid);
    return parseInt(code[--pos], 16);
  }
  function visit(face: Triangle, depth: number) {
    if (depth > 32) throw Error(invalid);
    const token = nibble(),
      split = token & 3,
      side = token >> 2;
    if (!split) {
      let state = side === 3 ? 3 + nibble() : side;
      // Prusa MM painting v2 reserves EC for states 17 and above.
      if (encoding === "prusa-v2" && state === 17)
        state += nibble() + 16 * nibble();
      // Bambu continues with another nibble for each F after the C marker.
      if (encoding === "bambu" && state === 18) {
        let extra;
        do {
          extra = nibble();
          state += extra;
        } while (extra === 15);
      }
      if (state > 255) throw Error(invalid);
      emit(face, state ? state - 1 : undefined);
      return;
    }
    if (side > 2) throw Error(invalid);
    const a = face[side],
      b = face[(side + 1) % 3],
      c = face[(side + 2) % 3];
    const bc = mid(b, c);
    if (split === 1) {
      visit([bc, c, a], depth + 1);
      visit([a, b, bc], depth + 1);
    } else {
      const ab = mid(a, b),
        ca = mid(c, a);
      if (split === 2) {
        visit([b, c, ca], depth + 1);
        visit([ab, b, ca], depth + 1);
      } else {
        visit([ab, bc, ca], depth + 1);
        visit([bc, c, ca], depth + 1);
        visit([ab, b, bc], depth + 1);
      }
      visit([a, ab, ca], depth + 1);
    }
  }
  visit(triangle, 0);
  if (pos) throw Error(invalid);
}

export type Surface = {
  vertices: number[];
  faces: number[];
  paint: (string | number | undefined)[];
  transform: Matrix4;
  paintEncoding?: "prusa-v2" | "bambu";
};

export function surfacePaint(surfaces: Surface[], base: number) {
  if (!surfaces.some((s) => s.paint.length)) return;
  let positions = new Float32Array(
    9 * surfaces.reduce((n, s) => n + s.faces.length / 3, 0),
  );
  const tools: number[] = [];
  function emit(face: Triangle, tool = base) {
    const offset = tools.length * 9;
    if (offset >= positions.length) {
      const larger = new Float32Array(positions.length * 2);
      larger.set(positions);
      positions = larger;
    }
    for (let i = 0; i < 3; i++) face[i].toArray(positions, offset + 3 * i);
    tools.push(tool);
  }
  const face: Triangle = [new Vector3(), new Vector3(), new Vector3()];
  for (const { vertices, faces, paint, transform, paintEncoding } of surfaces) {
    for (let i = 0; i < faces.length; i += 3) {
      for (let j = 0; j < 3; j++)
        face[j].fromArray(vertices, 3 * faces[i + j]).applyMatrix4(transform);
      const value = paint[i / 3];
      if (typeof value === "string")
        decodePaint(value, face, paintEncoding, emit);
      else emit(face, value);
    }
  }
  return paintLookup(
    positions.subarray(0, tools.length * 9),
    Uint8Array.from(tools),
    base,
  );
}

export type PaintData = {
  positions: Float32Array;
  tools: Uint8Array;
  base: number;
  tree: ReturnType<typeof MeshBVH.serialize>;
};

export function restorePaint({ positions, tools, base, tree }: PaintData) {
  return paintLookup(positions, tools, base, tree);
}

function paintLookup(
  positions: Float32Array,
  tools: Uint8Array,
  base: number,
  serialized?: PaintData["tree"],
) {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  const tree = serialized
    ? MeshBVH.deserialize(serialized, geometry, { setIndex: false })
    : new MeshBVH(geometry, { indirect: true });
  const point = new Vector3(),
    hit = { point: new Vector3(), distance: 0, faceIndex: 0 };
  const lookup = (x: number, y: number, z: number, depth: number) => {
    const nearest = tree.closestPointToPoint(point.set(x, y, z), hit, 0, depth);
    return nearest && nearest.distance <= depth
      ? tools[nearest.faceIndex]
      : base;
  };
  return Object.assign(lookup, {
    data: {
      positions,
      tools,
      base,
      tree: serialized ?? MeshBVH.serialize(tree, { cloneBuffers: false }),
    },
  });
}
export type Paint = ReturnType<typeof surfacePaint>;

export function* painted(
  path: PrintPath,
  paint: Paint,
  minZ: number,
): Generator<PrintPath> {
  if (!paint) {
    yield path;
    return;
  }
  const { points, closed, z, height } = path;
  const depth = Math.max(2 * path.width, 3 * height);
  const midZ = minZ + z - height / 2;
  let first: PrintPath | undefined;
  let run = [points[0]],
    tool = -1,
    split = false;
  for (let i = 1; i < points.length + Number(closed); i++) {
    const a = points[i - 1],
      b = points[i % points.length];
    const dx = b[0] - a[0],
      dy = b[1] - a[1];
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 0.2));
    for (let j = 0; j < steps; j++) {
      const t = (j + 0.5) / steps;
      const next = paint(a[0] + dx * t, a[1] + dy * t, midZ, depth);
      if (tool !== -1 && tool !== next) {
        if (j) run.push([a[0] + (dx * j) / steps, a[1] + (dy * j) / steps]);
        const road = { ...path, points: run, closed: false, tool };
        if (closed && !split) first = road;
        else yield road;
        split = true;
        run = [run.at(-1)!];
      }
      tool = next;
    }
    run.push(b);
  }
  // A closed loop can start in the middle of a continuous extrusion.
  if (first) {
    if (first.tool === tool) run = run.concat(first.points.slice(1));
    else yield first;
  }
  if (tool !== -1)
    yield {
      ...path,
      points: split ? run : points,
      closed: closed && !split,
      tool,
    };
}
