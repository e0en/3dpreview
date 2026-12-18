// Store differences between adjacent RGBA16F texels as wrapping integers.
// Separating the high bytes gives gzip long runs of repeated values.
export function packLighting(words: Uint16Array) {
  const bytes = new Uint8Array(words.byteLength);
  for (let i = 0; i < words.length; i++) {
    const delta = words[i] - (i < 4 ? 0 : words[i - 4]);
    bytes[i] = delta;
    bytes[i + words.length] = delta >> 8;
  }
  return bytes;
}

export function unpackLighting(bytes: Uint8Array) {
  const words = new Uint16Array(bytes.length / 2);
  for (let i = 0; i < words.length; i++) {
    const delta = bytes[i] | (bytes[i + words.length] << 8);
    words[i] = delta + (i < 4 ? 0 : words[i - 4]);
  }
  return words.buffer;
}
