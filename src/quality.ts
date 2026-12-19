const livePixelBudget = 3_500_000;

export function previewSize(
  w: number,
  h: number,
  pixelRatio: number,
  motionScale: number,
  limit: number,
) {
  const scale =
    motionScale *
    Math.min(
      Math.max(pixelRatio, 1.5),
      Math.sqrt(livePixelBudget / (w * h)),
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

// Aim for 40 ms per submission and spread the remaining rows across equal batches.
export function nextShadowRows(
  previous: number,
  elapsedMs: number,
  remaining: number,
) {
  const capacity = Math.max(
    1,
    Math.floor((previous * 40) / Math.max(1, elapsedMs)),
  );
  return Math.ceil(remaining / Math.ceil(remaining / capacity));
}

// Keep fast frames in one submission. Above a display interval, separate the
// normal pass. For slower frames, aim for ~33 ms per pass across three stages.
export function refinementBatches(frameMs: number) {
  return frameMs <= 1000 / 60 ? 0 : Math.min(8, Math.ceil(frameMs / 100));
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

// Keep path order for equal-depth fragments. Learn which ranges are expensive
// across jittered samples of the same view, including the final floor pass.
export class ShadingBudget {
  readonly divisions = 64;
  private costs = new Float32Array(this.divisions);
  private estimate = 4;
  private pending?: { first: number; end: number; start: number };
  active = false;

  end(first: number) {
    let end = first;
    let ms = 0;
    while (end < this.divisions) {
      const cost = this.costs[end] || this.estimate;
      if (end > first && ms + cost > 32) break;
      ms += cost;
      end++;
    }
    return end;
  }

  // Use a conservative estimate for the first 4× MSAA sample, then replace
  // it with measured costs as each range finishes.
  beginMsaa() {
    for (let i = 0; i < this.costs.length; i++) this.costs[i] *= 2;
  }

  begin(first: number, end: number, start: number) {
    this.pending = { first, end, start };
  }

  finish(now: number) {
    if (!this.pending) return;
    const { first, end, start } = this.pending;
    this.pending = undefined;
    const cost = Math.max(1, now - start) / (end - first);
    this.costs.fill(cost, first, end);
    // Grow cautiously when the next range has never been measured.
    this.estimate = Math.max(2, cost);
  }
}
