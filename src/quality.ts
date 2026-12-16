// Don't treat initial upload, shader compilation or an isolated stall as sustained load.
export class MotionQuality {
  level = 0;
  private slow = 0;
  private fast = 0;
  private last = -Infinity;
  sample(start: number, duration: number) {
    if (start - this.last > 350) {
      this.slow = this.fast = 0;
      this.last = start + duration;
      return;
    }
    this.last = start + duration;
    this.slow = duration > 34 ? this.slow + 1 : 0;
    this.fast = duration < 23 ? this.fast + 1 : 0;
    if (this.slow >= 4 && this.level < 2) {
      this.level++;
      this.slow = 0;
    } else if (this.fast >= 10 && this.level > 0) {
      this.level--;
      this.fast = 0;
    }
  }
  scale(moving: boolean, now = this.last) {
    if (now - this.last > 1000) this.level = 0;
    return moving ? [1, 0.85, 0.7][this.level] : 1;
  }
}
