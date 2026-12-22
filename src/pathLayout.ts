export const gridSize = 160;
export const shadowSize = gridSize * 3;
export const shadowMipCount = Math.floor(Math.log2(shadowSize)) + 1;
// Shared instance layout for path() in print.wgsl.
const sizes = [3, 3, 2, 1, 2, 2, 2] as const;
export const pathAttributes = sizes.map((size, i) => ({
  size,
  offset: sizes.slice(0, i).reduce<number>((n, k) => n + k * 4, 0),
}));
export const stride = sizes.reduce<number>((n, k) => n + k, 0);
