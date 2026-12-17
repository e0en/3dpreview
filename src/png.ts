// WebGPU pads copy rows to 256 bytes. ImageData expects tightly packed,
// straight-alpha RGBA, even when the canvas uses premultiplied BGRA.
export function unpackPixels(
  source: Uint8Array,
  bytesPerRow: number,
  bgra: boolean,
  { width, height, data }: ImageData,
) {
  const red = bgra ? 2 : 0;
  const blue = bgra ? 0 : 2;
  let dst = 0;
  for (let y = 0; y < height; y++) {
    let src = y * bytesPerRow;
    for (let x = 0; x < width; x++, src += 4) {
      const alpha = source[src + 3];
      const scale = alpha ? 255 / alpha : 0;
      data[dst++] = source[src + red] * scale;
      data[dst++] = source[src + 1] * scale;
      data[dst++] = source[src + blue] * scale;
      data[dst++] = alpha;
    }
  }
}
