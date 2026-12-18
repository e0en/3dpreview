export type Sublayer = { tool: number; ratio: number };

type Mix = {
  parts: [number, number][];
  balance: number[];
  selected: number;
  last?: number;
};
export type Spectrum = Record<number, Mix>;
export type Mixing = {
  spectrum: Spectrum;
  stacks: Record<number, [number, number][]>;
};
export class Palette {
  static fromMesh(colors?: string[], mixing?: Mixing) {
    const palette = new Palette();
    colors?.forEach((color, i) => {
      if (color) palette.colors[i] = color;
    });
    if (mixing) {
      for (const [id, parts] of Object.entries(mixing.stacks))
        palette.sublayers.set(
          +id,
          parts.map(([tool, ratio]) => ({ tool, ratio })),
        );
      for (const [id, mix] of Object.entries(mixing.spectrum))
        palette.mixes.set(+id, mix);
    }
    return palette;
  }
  sublayers = new Map<number, Sublayer[]>();
  colors: string[] = [];
  mixes = new Map<number, Mix>();
}
