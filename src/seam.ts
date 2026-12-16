export type Station = {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  s: number;
};

// Round off a closed join with a small bead centred on the meeting point.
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
  const radius = 0.8 * width;
  const cuts = [radius / 2, radius, b.s - radius, b.s - radius / 2];
  const result: Station[] = [];
  function append(p: Station) {
    const t = Math.min(1, Math.min(p.s, b.s - p.s) / radius);
    const gain = (1 - t) ** 2 * (1 + 2 * t);
    const lift = p.h * 0.0865 * gain;
    result.push(
      gain
        ? { ...p, z: p.z + lift, h: p.h + lift, w: p.w * (1 + 0.09 * gain) }
        : p,
    );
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
