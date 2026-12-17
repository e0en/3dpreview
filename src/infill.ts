import type { CrossSection, SimplePolygon } from "manifold-3d";
import type { SliceSettings } from "./sliceSettings.ts";

// Pair crossings across all contours so holes remain empty.
export function* fill(
  polygons: SimplePolygon[],
  spacing: number,
  axis: 0 | 1,
  offset = 0,
): Generator<SimplePolygon> {
  const rows = new Map<number, number[]>();
  let crossings = 0;
  for (const loop of polygons) {
    let a = loop.at(-1)!;
    for (const b of loop) {
      const lo = Math.min(a[axis], b[axis]),
        hi = Math.max(a[axis], b[axis]);
      for (
        let i = Math.ceil((lo - offset) / spacing);
        i * spacing + offset < hi;
        i++
      ) {
        if (++crossings > 1_000_000) throw Error("Layer is too complex.");
        const t = (i * spacing + offset - a[axis]) / (b[axis] - a[axis]);
        const row = rows.get(i) ?? [];
        row.push(a[1 - axis] + t * (b[1 - axis] - a[1 - axis]));
        rows.set(i, row);
      }
      a = b;
    }
  }
  for (const [i, row] of rows) {
    row.sort((a, b) => a - b);
    const v = i * spacing + offset;
    for (let j = 1; j < row.length; j += 2) {
      const a = row[j - 1],
        b = row[j];
      yield axis
        ? [
            [a, v],
            [b, v],
          ]
        : [
            [v, a],
            [v, b],
          ];
    }
  }
}

// Solve sin(x)cos(y) + sin(y)cos(z) + sin(z)cos(x) = 0 along the
// better-conditioned axis. Each branch repeats once per period.
function* gyroid(
  polygons: SimplePolygon[],
  spacing: number,
  z: number,
): Generator<SimplePolygon> {
  // Mean curve length per unit cell is about 2.45 times its side.
  const period = 2.45 * spacing;
  const phase = (z * 2 * Math.PI) / period;
  const s = Math.sin(phase),
    c = Math.cos(phase);
  const swap = Math.abs(s) > Math.abs(c);
  const samples = 24,
    step = period / samples;
  for (const branch of [0, 1]) {
    const wave = Array.from({ length: samples }, (_, i) => {
      const u = (i * 2 * Math.PI) / samples;
      const a = swap ? Math.cos(u) : c;
      const b = swap ? s : Math.sin(u);
      const d = swap ? -c * Math.sin(u) : -s * Math.cos(u);
      const angle = Math.asin(Math.max(-1, Math.min(1, d / Math.hypot(a, b))));
      // atan2 wraps at ±π when cos(z) is negative. Keep each branch continuous.
      const phaseShift =
        !swap && c < 0 ? Math.PI + Math.atan(b / a) : Math.atan2(b, a);
      return (
        (((branch ? Math.PI - angle : angle) - phaseShift) * period) /
        (2 * Math.PI)
      );
    });
    function shift(x: number) {
      const i = Math.floor(x / step),
        k = ((i % samples) + samples) % samples;
      return wave[k] + (x / step - i) * (wave[(k + 1) % samples] - wave[k]);
    }
    // Subdivide at wave knots before flattening. Straight scanlines then
    // clip against both exterior and hole boundaries without approximation
    // beyond the piecewise linear wave itself.
    function* knots(a: number, b: number) {
      const direction = Math.sign(b - a);
      if (!direction) return;
      for (
        let i = Math.floor((direction * a) / step) + 1;
        i * step < direction * b;
        i++
      )
        yield direction * i * step;
    }
    let vertices = 0;
    const flat = polygons.map((loop) => {
      const path: SimplePolygon = [];
      let [x, y] = loop.at(-1)!;
      if (swap) [x, y] = [y, x];
      for (const p of loop) {
        const u = p[swap ? 1 : 0],
          v = p[swap ? 0 : 1];
        for (const t of knots(x, u)) {
          if (++vertices > 1000000) throw Error("Layer is too complex.");
          path.push([t, y + ((v - y) * (t - x)) / (u - x) - shift(t)]);
        }
        path.push([u, v - shift(u)]);
        x = u;
        y = v;
      }
      return path;
    });
    for (const [[x, y], [u]] of fill(flat, period, 1)) {
      const point = (t: number): [number, number] =>
        swap ? [y + shift(t), t] : [t, y + shift(t)];
      const points = [point(x)];
      for (const t of knots(x, u)) points.push(point(t));
      points.push(point(u));
      yield points;
    }
  }
}

export function* angledFill(
  polygons: SimplePolygon[],
  spacing: number,
  degrees: number,
  offset = 0,
) {
  const angle = (degrees * Math.PI) / 180,
    c = Math.cos(angle),
    s = Math.sin(angle);
  const rotated = polygons.map((loop) =>
    loop.map(([x, y]): [number, number] => [c * x + s * y, c * y - s * x]),
  );
  for (const line of fill(rotated, spacing, 1, offset)) {
    yield line.map(([x, y]): [number, number] => [
      c * x - s * y,
      s * x + c * y,
    ]);
  }
}

export function* infill(
  core: CrossSection,
  pattern: SliceSettings["infillPattern"],
  spacing: number,
  layer: number,
  z: number,
) {
  if (core.isEmpty()) return;
  if (pattern === "Concentric") {
    for (let inset = spacing / 2; ; inset += spacing) {
      const ring = core.offset(-inset, "Miter");
      const loops = ring.toPolygons();
      ring.delete();
      if (!loops.length) return;
      for (const points of loops) yield { points, closed: true };
    }
  }
  const polygons = core.toPolygons();
  if (pattern === "Gyroid") {
    for (const points of gyroid(polygons, spacing, z))
      yield { points, closed: false };
    return;
  }
  if (
    pattern === "Rectilinear" ||
    pattern === "Aligned" ||
    pattern === "Grid"
  ) {
    for (const axis of [0, 1] as const) {
      if (pattern === "Rectilinear" && axis !== layer % 2) continue;
      if (pattern === "Aligned" && axis !== 0) continue;
      for (const points of fill(
        polygons,
        pattern === "Grid" ? 2 * spacing : spacing,
        axis,
      ))
        yield { points, closed: false };
    }
    return;
  }
  // Three families of lines. Shift one for stars, or all three with Z for cubic.
  for (const degrees of [0, 120, 240]) {
    const offset =
      pattern === "Cubic"
        ? z / Math.SQRT2
        : pattern === "Stars" && degrees === 0
          ? 1.5 * spacing
          : 0;
    for (const points of angledFill(polygons, 3 * spacing, degrees, offset))
      yield { points, closed: false };
  }
}
