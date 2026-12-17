import type { Model } from "./path";
export const fps = 30;

export function turnAngle(start: number, seconds: number, duration: number) {
  return (start + (360 * seconds) / duration) % 360;
}

export type VideoMotion = {
  turntable: boolean;
  timelapse: boolean;
  az: number;
  layer: number;
};

export function framePose(motion: VideoMotion, index: number, count: number) {
  // Rotation excludes the repeated endpoint. Layer buildup includes both ends.
  return {
    az: motion.turntable ? turnAngle(motion.az, index, count) : motion.az,
    layer: motion.timelapse
      ? 1 + Math.round(((motion.layer - 1) * index) / (count - 1))
      : motion.layer,
  };
}

// Keep the viewport aspect ratio and use even dimensions for 4:2:0 video.
export function videoSize(width: number, height: number, longEdge: number) {
  const scale = longEdge / Math.max(width, height);
  const even = (n: number) => Math.max(2, 2 * Math.round((n * scale) / 2));
  return { width: even(width), height: even(height) };
}

export function aspectLabel(width: number, height: number) {
  let a = width,
    b = height;
  while (b) [a, b] = [b, a % b];
  if (Math.max(width, height) / a <= 32) return width / a + ":" + height / a;
  // Arbitrary viewport dimensions can reduce to unwieldy ratios.
  return width > height
    ? "≈" + (width / height).toFixed(2) + ":1"
    : "≈1:" + (height / width).toFixed(2);
}

export const standardSizes = [
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
  { width: 720, height: 1280 },
  { width: 1080, height: 1920 },
  { width: 1080, height: 1080 },
  { width: 1080, height: 1350 },
];

// Pan is in clip coordinates. Keep its world-space offset and the scale
// of the shorter side when the output aspect differs from the viewport.
export function cameraFrame(
  { x, y, zoom }: { x: number; y: number; zoom: number },
  w: number,
  h: number,
  width = w,
  height = h,
) {
  const half = (h < 380 ? 0.91 : 0.772) / zoom;
  const horizontal = Math.max(1, width / height);
  const vertical = Math.max(1, height / width);
  return {
    halfWidth: half * horizontal,
    halfHeight: half * vertical,
    x: (x * Math.max(1, w / h)) / horizontal,
    y: (y * Math.max(1, h / w)) / vertical,
  };
}

export function fitZoom({ low, high, framing }: Model, w: number, h: number) {
  if (!framing || !w || !h) return 1;
  const span = Math.max(1, ...high.map((v, i) => v - low[i]));
  const frame = cameraFrame({ x: 0, y: 0, zoom: 1 }, w, h);
  const fill = h < 450 ? 0.76 : 0.82;
  const zoom =
    fill *
    2 *
    span *
    Math.min(
      frame.halfWidth / framing.width,
      frame.halfHeight / framing.height,
    );
  return Math.min(15, Math.max(0.25, zoom));
}
