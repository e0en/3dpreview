import layouts from "./sceneLayout.json" with { type: "json" };
import { renderMaterial, type View } from "./material.ts";
import type { Model } from "./path.ts";
import type { renderCore } from "./bridge.ts";

export function writeMaterials(
  u: Float32Array,
  model: Pick<Model, "tools" | "colors" | "colorMix" | "sublayers">,
  v: Pick<View, "materials" | "blend">,
  core: ReturnType<typeof renderCore>,
) {
  const { tools, colors, colorMix, sublayers } = model;
  const slots = v.materials.map((m, i) => {
    const tool = tools[i];
    // Only an unchanged file swatch may use its tool's display alias.
    const alias =
      colorMix && colorMix !== "spectrum" && m.color === colors[tool]
        ? colorMix[tool]
        : undefined;
    return [renderMaterial(m), alias ?? ""];
  });
  const stacks = Object.fromEntries(
    ((v.blend && sublayers) || []).map(([id, parts]) => [
      id,
      parts.map((p) => [p.tool, p.ratio]),
    ]),
  );
  const data = core.materials({ slots, tools, blend: v.blend, stacks });
  const s = layouts.Scene;
  u.set(data.subarray(s.inclusions, s.beadProfile), s.inclusions);
  u[s.transmitting] = data[s.transmitting];
  return !!data[s.transmitting];
}
