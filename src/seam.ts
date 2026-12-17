export type Station = {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  s: number;
};

function footprint(distance: number, radius: number) {
  const t = Math.min(1, Math.abs(distance) / radius);
  return (1 - t) ** 2 * (1 + 2 * t);
}

// The stop leaves a raised shoulder and the restart draws up the lower flank.
// Sample by arc length so splitting a move doesn't change the profile.
export function prepareSeam(points: Station[]): Station[] | undefined {
  const a = points[0],
    b = points.at(-1)!;
  const width = Math.min(a.w, b.w);
  if (points.length < 4 || b.s < 3 * width || points.some((p) => p.z !== a.z))
    return;
  const dx = a.x - b.x,
    dy = a.y - b.y;
  const gap = Math.hypot(dx, dy);
  if (gap > width / 2) return;
  if (gap > 0) {
    const prev = points.at(-2)!,
      next = points[1];
    if (
      (b.x - prev.x) * dx + (b.y - prev.y) * dy < 0 ||
      (next.x - a.x) * dx + (next.y - a.y) * dy < 0
    )
      return;
  }
  // Sample the two lobes in bead widths, including their outer limits.
  const cuts = [
    0.22 * width,
    0.56 * width,
    b.s - 0.98 * width,
    b.s - 0.28 * width,
  ];
  const result: Station[] = [];
  function append(p: Station) {
    if (p.s >= cuts[1] && p.s <= cuts[2]) {
      result.push(p);
      return;
    }
    // Measure from the restart, counting the unextruded gap on the stop side.
    const arc = p.s < b.s / 2 ? p.s : p.s - b.s - gap;
    const ridge = 0.16 * footprint(arc + gap + 0.28 * width, 0.7 * width);
    const recess =
      (0.13 + (0.5 * gap) / width) *
      footprint(arc - 0.12 * width, 0.44 * width);
    const lift = p.h * 0.55 * ridge;
    result.push({
      ...p,
      z: p.z + lift,
      h: p.h + lift - p.h * 0.48 * recess,
      w: p.w * (1 + ridge - recess),
    });
  }
  append(a);
  let k = 0;
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1],
      q = points[i];
    while (k < cuts.length && cuts[k] <= q.s) {
      const s = cuts[k++];
      if (Math.min(s - p.s, q.s - s) < 0.0001) continue;
      const t = (s - p.s) / (q.s - p.s);
      append({
        x: p.x + (q.x - p.x) * t,
        y: p.y + (q.y - p.y) * t,
        z: p.z,
        w: p.w + (q.w - p.w) * t,
        h: p.h + (q.h - p.h) * t,
        s,
      });
    }
    if (q !== b || gap >= 0.0001) append(q);
  }
  result.push(result[0]);
  return result;
}
