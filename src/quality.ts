// Don't treat initial upload, shader compilation or an isolated stall as sustained load.
export class MotionQuality {
  private level = 0;
  private late = 0;
  private slow = 0;
  private fast = 0;
  private last = -Infinity;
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
    const recovery = this.level === 2 ? 23 : 12;
    this.fast = duration < recovery ? this.fast + 1 : 0;
    if (
      (this.level === 0 && this.late >= 8) ||
      (this.slow >= 4 && this.level < 2)
    ) {
      this.level++;
      this.late = this.slow = this.fast = 0;
    } else if (this.fast >= 10 && this.level > 0) {
      this.level--;
      this.fast = 0;
    }
  }
  settings(moving: boolean, now = this.last) {
    if (now - this.last > 1000) this.level = 0;
    // Keep MSAA through the first slowdown and avoid a second canvas resize.
    return {
      scale: moving && this.level > 0 ? 0.9 : 1,
      temporal: moving && this.level === 2,
    };
  }
}
