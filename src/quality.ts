export const livePixelBudget = 3_500_000;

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

// Don't treat initial upload, shader compilation or an isolated stall as sustained load.
export class MotionQuality {
  private level: number;
  private late = 0;
  private slow = 0;
  private fast = 0;
  private last = -Infinity;

  constructor(startLight = false) {
    this.level = startLight ? 2 : 0;
  }

  sample(start: number, duration: number) {
    if (start - this.last > 350) {
      this.late = this.slow = this.fast = 0;
      this.last = start + duration;
      return;
    }
    this.last = start + duration;
    // Try a modest resolution reduction when repeatedly missing 60 Hz.
    this.late = duration > 1000 / 60 ? this.late + 1 : 0;
    this.slow = duration > 34 ? this.slow + 1 : 0;
    // A faster single-sample frame must leave room for restoring 4× MSAA.
    const recovery = this.level === 2 ? 9 : 12;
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

// Keep the first frame centered. Later samples cover a 1.5 pixel footprint.
function halton(index: number, base: number) {
  let value = 0,
    weight = 1;
  while (index > 0) {
    weight /= base;
    value += weight * (index % base);
    index = Math.floor(index / base);
  }
  return value;
}
export function jitter(sample: number, radius: number) {
  return sample === 0
    ? [0, 0]
    : [2, 3].map((base) => (halton(sample, base) - 0.5) * 2 * radius);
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
