import {
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  WebMOutputFormat,
  canEncodeVideo,
  QUALITY_HIGH,
} from "mediabunny";
import { fps, framePose, type VideoMotion } from "./turntable";

export async function encodeVideo(
  size: { width: number; height: number },
  motion: VideoMotion,
  seconds: number,
  signal: AbortSignal,
  draw: (
    ctx: CanvasRenderingContext2D,
    pose: ReturnType<typeof framePose>,
  ) => void | Promise<void>,
  progress: (fraction: number) => void,
) {
  const canvas = Object.assign(document.createElement("canvas"), size);
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw Error("Canvas unavailable.");
  const options = { ...size, frameRate: fps, quality: QUALITY_HIGH };
  const codec = (await canEncodeVideo("avc", options))
    ? "avc"
    : (await canEncodeVideo("vp9", options))
      ? "vp9"
      : (await canEncodeVideo("vp8", options))
        ? "vp8"
        : null;
  if (!codec)
    throw Error(
      "No supported video encoder. Try a smaller size or another browser.",
    );
  signal.throwIfAborted();
  const format =
    codec === "avc" ? new Mp4OutputFormat() : new WebMOutputFormat();
  const target = new BufferTarget();
  const output = new Output({ format, target });
  const source = new CanvasSource(canvas, { codec, quality: QUALITY_HIGH });
  output.addVideoTrack(source, { frameRate: fps });
  try {
    await output.start();
    const count = fps * seconds;
    let lastUpdate = performance.now();
    for (let i = 0; i < count; i++) {
      signal.throwIfAborted();
      await draw(ctx, framePose(motion, i, count));
      signal.throwIfAborted();
      await source.add(i / fps, 1 / fps);
      if (performance.now() - lastUpdate > 80) {
        progress((i + 1) / count);
        await new Promise((resolve) => setTimeout(resolve, 0));
        lastUpdate = performance.now();
      }
    }
    signal.throwIfAborted();
    await output.finalize();
    return {
      blob: new Blob([target.buffer!], { type: format.mimeType }),
      extension: format.fileExtension,
    };
  } finally {
    if (output.state === "started") await output.cancel();
  }
}
