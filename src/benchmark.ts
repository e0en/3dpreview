import { camera, material, neutralLight, type View } from "./material.ts";
import { stride, type Model } from "./path.ts";
import { remember, saved } from "./preferences.ts";

export const benchmarkSize = { width: 512, height: 512 };

// A single-wall cylinder with continuous tangents at the segment boundaries.
export function benchmarkScene(): { model: Model; view: View } {
  const sides = 64,
    rows = 64,
    radius = 12,
    width = 0.45,
    height = 0.25;
  const paths = new Float32Array(sides * rows * stride);
  const step = (2 * Math.PI) / sides;
  const chord = 2 * radius * Math.sin(step / 2);
  for (let row = 0; row < rows; row++) {
    const z = (row + 1) * height;
    for (let i = 0; i < sides; i++) {
      const a = i * step,
        b = (i + 1) * step;
      paths.set(
        [
          radius * Math.cos(a),
          radius * Math.sin(a),
          z,
          radius * Math.cos(b),
          radius * Math.sin(b),
          z,
          width,
          height,
          0,
          a + Math.PI / 2,
          b + Math.PI / 2,
          i * chord,
          0,
          width,
          height,
        ],
        (row * sides + i) * stride,
      );
    }
  }
  const pla = material();
  const r = radius + width / 2;
  return {
    model: {
      chunks: [paths],
      layers: Array.from({ length: rows }, (_, i) => (i + 1) * sides),
      tools: [0],
      colors: [pla.color],
      low: [-r, -r, 0],
      high: [r, r, rows * height],
    },
    view: {
      ...neutralLight,
      cam: camera,
      materials: [pla],
      layer: rows,
      light: 0,
      bg: 0,
      customColor: "#FFFFFF",
      blend: false,
      hidden: 0,
      banana: false,
    },
  };
}

export type Grade = "standard" | "low";
export function grade(ms: number): Grade {
  // Calibrated at 2.4 ms on the RTX 4090 and 28–33 ms on the 610M.
  return ms >= 20 ? "low" : "standard";
}

export async function measure(draw: () => Promise<void>) {
  await draw();
  const samples: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    await draw();
    const duration = performance.now() - start;
    if (duration <= 0 || !Number.isFinite(duration)) return;
    samples.push(duration);
    if (i === 1 && samples.every((ms) => ms > 50)) break;
  }
  return samples;
}

const key = "previewBenchmark";
export async function hardwareGrade(
  info: GPUAdapterInfo,
  slow: boolean,
  run: () => Promise<number[] | undefined>,
): Promise<Grade> {
  if (info?.isFallbackAdapter) return "low";
  const id = JSON.stringify([
    1,
    info?.vendor,
    info?.architecture,
    info?.device,
    info?.description,
    navigator.userAgent,
  ]);
  const cached = saved(key);
  if (cached) {
    try {
      const entry = JSON.parse(cached);
      const age = Date.now() - entry.time;
      if (
        entry.id === id &&
        age >= 0 &&
        age < 7 * 86400000 &&
        Number.isFinite(entry.ms) &&
        entry.ms > 0
      )
        return grade(entry.ms);
    } catch {
      // Replace malformed storage after a successful measurement.
    }
  }
  if (slow || document.hidden) return "standard";
  try {
    const samples = await run();
    if (!samples?.length || document.hidden) return "standard";
    const ms = samples.toSorted((a, b) => a - b)[
      Math.floor((samples.length - 1) / 2)
    ];
    remember(key, JSON.stringify({ id, time: Date.now(), ms, samples }));
    return grade(ms);
  } catch {
    return "standard";
  }
}
