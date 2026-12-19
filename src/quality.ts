const livePixelBudget = 3_500_000;

export function previewSize(
  w: number,
  h: number,
  pixelRatio: number,
  motionScale: number,
  limit: number,
  mode: "still" | "motion",
) {
  // Resolve thin layers at display density without enlarging motion frames.
  const pixelBudget =
    mode === "still" && pixelRatio >= 1.5 ? 5_000_000 : livePixelBudget;
  const scale =
    motionScale *
    Math.min(
      Math.max(pixelRatio, 1.5),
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
        quality.sample(start, (performance.now() - start) / this.limit);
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

  constructor(startLight = false, targetFps = 60) {
    this.frameBudget = 1000 / targetFps;
    this.level = startLight ? 2 : 0;
  }

  sample(start: number, duration: number) {
    if (start - this.last > 350) {
      this.late = this.slow = this.fast = 0;
      this.last = start + duration;
      return;
    }
    this.last = start + duration;
    // Try a modest resolution reduction when repeatedly missing the frame budget.
    this.late = duration > this.frameBudget ? this.late + 1 : 0;
    this.slow = duration > 2 * this.frameBudget ? this.slow + 1 : 0;
    // A faster single-sample frame must leave room for restoring 4× MSAA.
    const recovery = this.frameBudget * (this.level === 2 ? 0.54 : 0.72);
    this.fast = duration < recovery ? this.fast + 1 : 0;
    if (this.level < 2 && (this.late >= 8 || this.slow >= 4)) {
      this.level++;
      this.late = this.slow = this.fast = 0;
    } else if (this.fast >= 10 && this.level > 0) {
      this.level--;
      this.late = this.slow = this.fast = 0;
    }
  }
  settings(moving: boolean) {
    // Still frames use full quality without resetting the model's motion level.
    return {
      scale: moving && this.level > 0 ? 0.9 : 1,
      prepareTemporal: moving && this.level > 0,
      temporal: moving && this.level === 2,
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
