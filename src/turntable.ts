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
