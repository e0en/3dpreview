export function bananaMesh() {
  const positions = [
    0, 0.01, 0.028, 0.07, 0.15, 0.3, 0.49, 0.64, 0.76, 0.84, 0.89, 0.92, 0.975,
    0.99, 1,
  ];
  const radii = [
    0.1, 3.5, 5, 9.5, 15.5, 19, 20.5, 19.6, 16.7, 11.8, 7, 4.5, 4.3, 5.5, 0.1,
  ];
  const sides = 48,
    steps = 100;
  const vertices = new Float32Array((steps + 1) * sides * 6);
  const indices: number[] = [];
  const low = [Infinity, Infinity, Infinity],
    high = [-Infinity, -Infinity, -Infinity];
  const spine: number[] = [];
  let k = 1;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps,
      a = -1.04 + 2.2 * t;
    const x = Math.sin(a),
      y = -Math.cos(a),
      z = 18 + 10 * (2 * t - 1) ** 2 + 8 * t ** 7;
    while (positions[k] < t) k++;
    const f = (t - positions[k - 1]) / (positions[k] - positions[k - 1]);
    const radius = radii[k - 1] * (1 - f) + radii[k] * f;
    spine.push(102 * x, 90 + 102 * y, z, radius);
    for (let j = 0; j < sides; j++) {
      const phi = (2 * Math.PI * j) / sides;
      const r = radius * (1 + 0.044 * Math.cos(5 * (phi + 0.32 * t)));
      const distance = 102 + r * Math.cos(phi);
      const p = [distance * x, 90 + distance * y, z + 0.88 * r * Math.sin(phi)];
      const v = i * sides + j,
        next = i * sides + ((j + 1) % sides);
      vertices.set(p, 6 * v);
      for (let axis = 0; axis < 3; axis++) {
        low[axis] = Math.min(low[axis], vertices[6 * v + axis]);
        high[axis] = Math.max(high[axis], vertices[6 * v + axis]);
      }
      if (i < steps)
        indices.push(v, v + sides, next, v + sides, next + sides, next);
    }
  }
  const delta = (a: number, b: number) =>
    [0, 1, 2].map((d) => vertices[6 * a + d] - vertices[6 * b + d]);
  for (let i = 0; i <= steps; i++) {
    for (let j = 0; j < sides; j++) {
      const v = i * sides + j;
      const [a, b, c] = delta(
        i === steps ? v : v + sides,
        i === 0 ? v : v - sides,
      );
      const [x, y, z] = delta(
        i * sides + ((j + 1) % sides),
        i * sides + ((j + sides - 1) % sides),
      );
      const n = [b * z - c * y, c * x - a * z, a * y - b * x];
      const length = Math.hypot(...n);
      vertices.set(
        n.map((value) => value / length),
        6 * v + 3,
      );
    }
  }
  // The density grid only needs elliptical slices for shadows and reflections.
  const mass = [];
  for (let i = 0; i < steps * 4; i += 4) {
    const r = (spine[i + 3] + spine[i + 7]) / 2;
    mass.push(
      ...spine.slice(i, i + 3),
      ...spine.slice(i + 4, i + 7),
      2 * r,
      1.76 * r,
      -1,
      0,
      0,
      0,
      0,
      2 * r,
      1.76 * r,
    );
  }
  return {
    vertices,
    indices: new Uint16Array(indices),
    mass: new Float32Array(mass),
    low,
    high,
  };
}
