// A canvas round trip rounds some half-integer channel values differently
// from Uint8ClampedArray. Sample all channel/alpha pairs once per browser.
function straightChannels() {
  const table = new Uint8ClampedArray(256 * 256);
  for (let a = 1; a < 256; a++) {
    for (let c = 0; c < 256; c++) table[a * 256 + c] = c * (255 / a);
  }
  if (typeof document === "undefined") return table;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const pixels = ctx.createImageData(256, 256);
  for (let i = 0; i < table.length; i++) {
    pixels.data[i * 4] = table[i];
    pixels.data[i * 4 + 3] = i >>> 8;
  }
  ctx.putImageData(pixels, 0, 0);
  const decoded = ctx.getImageData(0, 0, 256, 256).data;
  for (let i = 0; i < table.length; i++) table[i] = decoded[i * 4];
  return table;
}
let channels: Uint8ClampedArray | undefined;

export class PngExportError extends Error {}

export function emptyPng() {
  return new PngExportError(
    "The PNG is empty. Check the framing and visible filaments.",
  );
}

// WebGPU pads copy rows to 256 bytes. PNG rows use straight-alpha RGBA.
export function unpackPixels(
  source: Uint8Array,
  bytesPerRow: number,
  bgra: boolean,
  { width, height, data }: Pick<ImageData, "width" | "height" | "data">,
  stride = width,
  xOffset = 0,
) {
  const red = bgra ? 2 : 0;
  const blue = bgra ? 0 : 2;
  const pixels = new Uint32Array(
    source.buffer,
    source.byteOffset,
    source.byteLength / 4,
  );
  const output = new Uint32Array(
    data.buffer,
    data.byteOffset,
    data.byteLength / 4,
  );
  let coverage = 0;
  for (let y = 0; y < height; y++) {
    let dst = y * stride + xOffset;
    let src = y * (bytesPerRow / 4);
    for (let x = 0; x < width; x++, src++, dst++) {
      const pixel = pixels[src];
      const alpha = pixel >>> 24;
      coverage |= alpha;
      if (alpha === 255) {
        output[dst] = bgra
          ? (pixel & 0xff00ff00) |
            ((pixel & 255) << 16) |
            ((pixel >>> 16) & 255)
          : pixel;
      } else if (!alpha) {
        output[dst] = 0;
      } else {
        const lut = (channels ??= straightChannels());
        const base = alpha * 256;
        data[dst * 4] = lut[base + source[src * 4 + red]];
        data[dst * 4 + 1] = lut[base + source[src * 4 + 1]];
        data[dst * 4 + 2] = lut[base + source[src * 4 + blue]];
        data[dst * 4 + 3] = alpha;
      }
    }
  }
  return coverage !== 0;
}
