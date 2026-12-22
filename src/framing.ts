import { camera } from "./material.ts";
import type { Model } from "./path.ts";

export type Bounds = Pick<Model, "low" | "high" | "framing">;

export function dimensions(model: Bounds) {
  return (
    model.high.map((v, i) => (v - model.low[i]).toFixed(1)).join(" × ") + " mm"
  );
}

export type CameraCore = {
  reflection_size(width: number, height: number, glass: boolean): number;
  fit_zoom(
    span: number,
    width: number,
    height: number,
    w: number,
    h: number,
  ): number;
};
export function reflectionFor(core: CameraCore) {
  return (width: number, height: number, glass: boolean) => {
    const packed = core.reflection_size(width, height, glass);
    return [packed & 0xffff, packed >>> 16];
  };
}

export function zoomFor(core: CameraCore) {
  return ({ low, high, framing }: Bounds, w: number, h: number) => {
    if (!framing) return 1;
    const span = Math.max(...high.map((v, i) => v - low[i]));
    return core.fit_zoom(span, framing.width, framing.height, w, h);
  };
}

export function initialCamera(
  fitZoom: ReturnType<typeof zoomFor> | undefined,
  model: Bounds | undefined,
  canvas: HTMLCanvasElement | null,
) {
  if (!model || !canvas || !fitZoom) return camera;
  const { low, high } = model;
  const width = high[0] - low[0],
    depth = high[1] - low[1];
  return {
    ...camera,
    az: depth > width * 1.5 ? -30 : camera.az,
    el: model.framing?.el ?? camera.el,
    zoom: fitZoom(model, canvas.clientWidth, canvas.clientHeight),
  };
}
