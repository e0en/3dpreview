import type { View } from "./material";

type Camera = View["cam"];
type Touch = Pick<
  PointerEvent,
  "clientX" | "clientY" | "pointerId" | "timeStamp"
>;
type Point = Pick<Touch, "clientX" | "clientY">;

function distance(a: Point, b: Point) {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

export class TouchCamera {
  private points = new Map<number, Touch>();
  private tap?: Touch;
  private gesture?: {
    mode: "rotate" | "pan" | "pinch";
    start: Touch;
    cam: Camera;
    span: number;
    moved: boolean;
  };

  down(e: Touch, cam: Camera) {
    this.points.set(e.pointerId, e);
    const tap = this.tap;
    this.tap = undefined;
    if (this.points.size > 2) {
      this.gesture = undefined;
      return;
    }
    const pinch = this.points.size === 2;
    const pan =
      tap && e.timeStamp - tap.timeStamp <= 320 && distance(e, tap) <= 36;
    this.gesture = {
      mode: pinch ? "pinch" : pan ? "pan" : "rotate",
      start: e,
      cam,
      moved: false,
      span: pinch ? this.span() : 0,
    };
  }

  private span() {
    const [a, b] = this.points.values();
    return Math.max(1, distance(a, b));
  }

  move(e: Touch, width: number, height: number): Camera | undefined {
    if (!this.points.has(e.pointerId)) return;
    this.points.set(e.pointerId, e);
    const g = this.gesture;
    if (!g) return;
    const { cam, start, mode } = g;
    if (mode === "pinch") {
      return {
        ...cam,
        zoom: Math.max(0.25, Math.min(15, (cam.zoom * this.span()) / g.span)),
      };
    }
    if (!g.moved && distance(e, start) < 5) return;
    g.moved = true;
    const dx = e.clientX - start.clientX,
      dy = e.clientY - start.clientY;
    if (mode === "pan")
      return {
        ...cam,
        x: cam.x + (2 * dx) / width,
        y: cam.y - (2 * dy) / height,
      };
    return {
      ...cam,
      az: (cam.az - dx * 0.45) % 360,
      el: Math.max(-89, Math.min(89, cam.el + dy * 0.38)),
    };
  }

  end(e: Touch, cancelled = false) {
    if (!this.points.delete(e.pointerId)) return;
    const g = this.gesture;
    if (
      !cancelled &&
      g?.mode === "rotate" &&
      !g.moved &&
      e.timeStamp - g.start.timeStamp <= 240 &&
      distance(g.start, e) < 5
    )
      this.tap = e;
    // Lifting a pinch finger must not turn the remaining touch into an orbit.
    this.gesture = undefined;
  }
}
