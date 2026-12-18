import type { Model, ReportMemory } from "./path.ts";
import type { Volume } from "./solid.ts";
import type { Palette, Spectrum } from "./palette.ts";

type Bridge = ReturnType<typeof import("./bridge.ts").slicer>;
export function begin(
  core: Bridge,
  stacks: Pick<Volume, "tool" | "paint" | "fuzzy">[],
  minZ: number,
  palette: Palette,
  waitSeed = false,
  waitMix = false,
  report?: ReportMemory,
  base = 0,
) {
  core.reset(report, base);
  stacks.forEach(({ paint }, i) => {
    if (paint) core.surface(i, paint);
  });
  const tools = palette.sublayers.size
    ? palette.colors.flatMap((_, i) => (palette.sublayers.has(i) ? [] : [i]))
    : [];
  core.send({
    op: "Begin",
    min_z: minZ,
    wait_seed: waitSeed,
    wait_mix: waitMix,
    tools: tools.length <= 32 ? tools : [],
    mixing: {
      spectrum: Object.fromEntries(palette.mixes),
      stacks: Object.fromEntries(
        [...palette.sublayers].map(([id, parts]) => [
          id,
          parts.map((p) => [p.tool, p.ratio]),
        ]),
      ),
    },
    volumes: stacks.map(({ tool, fuzzy }) => {
      return {
        tool,

        fuzzy: fuzzy && {
          spacing: fuzzy.spacing,
          thickness: fuzzy.thickness,
          all: fuzzy.mode === "all",
        },
      };
    }),
  });
}

export function finish(
  core: Bridge,
  palette: Palette,
  spectrum?: Spectrum,
  port?: MessagePort,
): Model | null {
  const data = core.send<{
    layers: number[];
    tools: number[];
    spectrum: Spectrum;
  }>({ op: "End", spectrum });
  port?.postMessage(data.spectrum);
  port?.close();
  const chunks = core.take();
  if (!data.layers.length) return null;
  return {
    layers: data.layers,
    tools: data.tools,
    chunks,
    colors: palette.colors,
    low: [],
    high: [],
    ...(palette.sublayers.size
      ? { sublayers: [...palette.sublayers], colorMix: {} }
      : {}),
  };
}
