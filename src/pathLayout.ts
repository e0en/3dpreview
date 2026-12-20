export const gridSize = 160;
// Shared instance layout for path() in print.wgsl.
const sizes = [3, 3, 2, 1, 2, 2, 2] as const;
export const pathAttributes = sizes.map((size, i) => ({
  size,
  offset: sizes.slice(0, i).reduce<number>((n, k) => n + k * 4, 0),
}));
export const stride = sizes.reduce<number>((n, k) => n + k, 0);

export function densityLayout(
  low: number[],
  high: number[],
  transmitting: boolean,
  columnWidth: number,
  { singleTool = false, singleMedium = false } = {},
) {
  const extent = high.map((v, i) => Math.max(1, v - low[i]));
  const pitch = Math.max(...extent) / gridSize;
  const cells = extent.map((n) =>
    transmitting ? gridSize : Math.min(gridSize, Math.ceil(n / pitch)) + 5,
  );
  // ColorMix reuses the deposit buffer for twelve packed layers per column.
  const words = Math.max(
    (singleTool && !columnWidth ? 1 : 2) * cells[0] * cells[1] * cells[2],
    12 * columnWidth ** 2,
  );
  return { cells, pitch, words, needsDye: transmitting && !singleMedium };
}
