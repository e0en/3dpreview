export const gridSize = 160;
// Shared instance layout for path() in print.wgsl.
const sizes = [3, 3, 2, 1, 2, 2, 2] as const;
export const pathAttributes = sizes.map((size, i) => ({
  size,
  offset: sizes.slice(0, i).reduce<number>((n, k) => n + k * 4, 0),
}));
export const stride = sizes.reduce<number>((n, k) => n + k, 0);
