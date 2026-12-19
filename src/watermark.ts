import watermarkURL from "../assets/watermark.svg?url";
import { useDarkWatermark } from "./material";
const icon = new Image();
icon.src = watermarkURL;

// Each export has its own canvas. Sample once so the mark stays stable during rotation.
const marks = new WeakMap<CanvasRenderingContext2D, HTMLCanvasElement>();

function drawMark(
  output: CanvasRenderingContext2D,
  size: number,
  inset: number,
) {
  const mark = document.createElement("canvas");
  // Keep the mark on the CPU too. Drawing a GPU-backed mark can clear the PNG on Wayland.
  const ctx = mark.getContext("2d", { willReadFrequently: true })!;
  const font = `600 ${size}px system-ui, sans-serif`;
  ctx.font = font;
  const label = "Rendered with 3D Print Preview";
  const side = Math.max(1, Math.round(1.55 * size));
  const textOffset = size + side;
  const w = textOffset + ctx.measureText(label).width + 0.8 * size;
  const h = 2.25 * size;
  mark.width = Math.ceil(w);
  mark.height = Math.ceil(h);
  ctx.font = font;
  const { width, height } = output.canvas;
  const pixels = output.getImageData(
    width - mark.width - inset,
    height - mark.height - inset,
    mark.width,
    mark.height,
  );
  const dark = useDarkWatermark(pixels.data);
  if (!dark) {
    ctx.shadowColor = "rgba(0, 0, 0, 0.85)";
    ctx.shadowBlur = size * 0.15;
    ctx.shadowOffsetY = size * 0.06;
  }
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "middle";
  ctx.drawImage(
    icon,
    Math.round(size * 0.5),
    Math.round((h - side) / 2),
    side,
    side,
  );
  ctx.fillText(label, textOffset, h / 2);
  if (dark) {
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = "#202124";
    ctx.fillRect(0, 0, mark.width, mark.height);
  }
  marks.set(output, mark);
  return mark;
}

export function markSize(width: number, height: number) {
  return Math.min(
    Math.max(13, Math.round(Math.min(width, height) / 56)),
    width / 23,
    height / 6,
  );
}
export function watermark(
  ctx: CanvasRenderingContext2D,
  size = markSize(ctx.canvas.width, ctx.canvas.height),
) {
  const { width, height } = ctx.canvas;
  const inset = Math.round(size);
  const mark = marks.get(ctx) ?? drawMark(ctx, size, inset);
  ctx.save();
  ctx.globalAlpha = 0.32;
  ctx.drawImage(mark, width - mark.width - inset, height - mark.height - inset);
  ctx.restore();
}

export function pngCanvas(width: number, height: number) {
  const image = document.createElement("canvas");
  image.width = width;
  image.height = height;
  const ctx = image.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw Error("Canvas unavailable.");
  return ctx;
}
export const prepareWatermark = () => icon.decode();
