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

export function orbitUniforms(
  u: Float32Array,
  previous: Float32Array | undefined,
  x: number,
  y: number,
  width: number,
  height: number,
  phase: number,
) {
  const { Scene: s, OrbitCamera: orbitLayout } = layouts;
  const camera = new Float32Array(orbitLayout.floats);
  for (const axis of ["right", "up", "eye"] as const)
    camera.set(u.subarray(s[axis], s[axis] + 4), orbitLayout[axis]);
  camera.set([x, y], orbitLayout.pans);
  const params = previous ?? new Float32Array(orbitLayout.floats);
  params.set([x, y], orbitLayout.pans + 2);
  // Keep the subpixel shift small to preserve fine filament texture.
  const offset = phase ? 0.25 : -0.25;
  u[s.pan] += offset / width;
  u[s.pan + 1] += offset / height;
  return { camera, params };
}
