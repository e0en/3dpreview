import type { Grade } from "./benchmark.ts";

export const previewModes = {
  auto: "Automatic",
  high: "High quality",
  light: "Lightweight",
  ultraLight: "Ultra lightweight",
};
export type PreviewMode = keyof typeof previewModes;
export type Tier = Exclude<PreviewMode, "auto">;

export function previewMode(value: string | null): PreviewMode {
  return value && Object.hasOwn(previewModes, value)
    ? (value as PreviewMode)
    : "auto";
}

export function sampleLimit(tier: Tier, transmission: boolean) {
  if (tier === "high") return 64;
  return (tier === "light" ? 8 : 4) * (transmission ? 2 : 1);
}

const livePixelBudget = 3_500_000;

export function previewSize(
  w: number,
  h: number,
  pixelRatio: number,
  motionScale: number,
  limit: number,
  mode: "still" | "motion",
  tier: Tier = "high",
) {
  // Resolve thin layers at display density without enlarging motion frames.
  const reduced = mode === "still" && tier !== "high";
  let pixelBudget = livePixelBudget;
  if (reduced) pixelBudget = tier === "light" ? 1_800_000 : 1_000_000;
  else if (mode === "still" && pixelRatio >= 1.5) pixelBudget = 5_000_000;
  const scale =
    motionScale *
    Math.min(
      Math.max(pixelRatio, reduced ? 1 : 1.5),
      Math.sqrt(pixelBudget / (w * h)),
      limit / Math.max(w, h),
    );
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    displayScale: Math.max(1, scale / pixelRatio),
  };
}

// Sample print Z at desktop export resolution without enlarging the shaded frame.
export function wallPrepassHeight(
  width: number,
  height: number,
  limit: number,
) {
  return Math.max(
    height,
    Math.min(height * 4, limit, Math.floor((4 * livePixelBudget) / width)),
  );
}

export class MotionQueue {
  private readonly frames = new Set<Promise<void>>();
  private readonly limit: number;

  constructor(slowNotifications: boolean) {
    // A 100 ms notification interval spans six frames at 60 Hz. Leave
    // room for scheduling jitter without letting old camera poses pile up.
    this.limit = slowNotifications ? 8 : 1;
  }

  get pending() {
    if (this.frames.size >= this.limit)
      return this.frames.values().next().value;
  }

  track(
    done: Promise<void>,
    quality: MotionQuality,
    start: number,
    onError: (reason: unknown) => void,
  ) {
    const frame = done.then(
      () => {
        this.frames.delete(frame);
        // Compare latency against the budget for the whole queue window.
        // Batched notifications don't measure the cost of one frame.
        if (!globalThis.document?.hidden)
          quality.sample(
            start,
            (performance.now() - start) / this.limit,
            this.limit > 1,
          );
      },
      (error) => {
        this.frames.delete(frame);
        onError(error);
      },
    );
    this.frames.add(frame);
  }
}

// Don't treat initial upload, shader compilation or an isolated stall as sustained load.
export class MotionQuality {
  private level: number;
  private late = 0;
  private slow = 0;
  private fast = 0;
  private last = -Infinity;

  private readonly frameBudget: number;
  private readonly automatic: boolean;
  private readonly adaptiveStill: boolean;
  constructor(
    mobile = false,
    targetFps = 60,
    mode: PreviewMode = "auto",
    grade: Grade = "standard",
  ) {
    this.automatic = mode === "auto";
    this.adaptiveStill = this.automatic && grade === "low";
    this.frameBudget = 1000 / targetFps;
    this.level = this.automatic && mobile ? 2 : 0;
    if (mode === "light" || this.adaptiveStill) this.level = 3;
    if (mode === "ultraLight") this.level = 4;
  }

  // A heavy model may reduce motion resolution on any GPU.
  get stillTier(): Tier {
    if (this.automatic && !this.adaptiveStill) return "high";
    if (this.level === 4) return "ultraLight";
    return this.level === 3 ? "light" : "high";
  }

  slowStill() {
    if (!this.adaptiveStill || this.level === 4) return;
    this.level = 4;
    this.late = this.slow = this.fast = 0;
  }

  sample(start: number, duration: number, batched = false) {
    if (!this.automatic) return;
    if (start - this.last > 350) {
      this.late = this.slow = this.fast = 0;
      this.last = start + duration;
      return;
    }
    this.last = start + duration;
    // Try a modest resolution reduction when repeatedly missing the frame budget.
    this.late = duration > this.frameBudget ? this.late + 1 : 0;
    this.slow =
      duration > (this.level === 3 ? 3 : 2) * this.frameBudget
        ? this.slow + 1
        : 0;
    // A faster single-sample frame must leave room for restoring 4× MSAA.
    const recovery = this.frameBudget * (this.level >= 2 ? 0.54 : 0.72);
    this.fast = duration < recovery ? this.fast + 1 : 0;
    if (
      (this.level < 2 && this.late >= 8) ||
      (this.level < 4 && this.slow >= 4)
    ) {
      // Batched completion times only approximate the cost of a single frame.
      this.level =
        !batched && this.slow >= 4
          ? Math.max(3, this.level + 1)
          : this.level + 1;
      this.late = this.slow = this.fast = 0;
    } else if (
      this.fast >= (this.level >= 3 ? 30 : 10) &&
      this.level > (this.adaptiveStill ? 3 : 0)
    ) {
      this.level--;
      this.late = this.slow = this.fast = 0;
    }
  }
  settings(moving: boolean) {
    // Still frames have an independent pixel budget.
    return {
      scale: moving ? [1, 0.9, 0.9, 0.58, 0.5][this.level] : 1,
      prepareTemporal: moving && this.level > 0,
      temporal: moving && this.level >= 2,
    };
  }
}

export function refinementDelay(completed: number, elapsed: number) {
  return completed === 16 ? Math.max(0, 350 - elapsed) : 0;
}

// Aim for one second of rendering, including the two samples already drawn.
export function autoPngSamples(firstTwoMs: number) {
  for (const count of [64, 32, 16, 8]) {
    if (firstTwoMs * count <= 2000) return count;
  }
  return 4;
}

export function reflectionSize(
  width: number,
  height: number,
  glass: boolean,
  enabled: boolean,
) {
  if (!enabled) return [1, 1];
  const divisor = Math.max(
    glass ? 4 : 8,
    Math.max(width, height) / (glass ? 480 : 240),
  );
  return [Math.ceil(width / divisor), Math.ceil(height / divisor)];
}
