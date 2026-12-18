import profiles from "./materials.json" with { type: "json" };
import layouts from "./sceneLayout.json" with { type: "json" };
import {
  colorMixPreset,
  mixingProfile,
  presets,
  rgb,
  type View,
} from "./material.ts";
import type { Model } from "./path.ts";
import type { optics } from "./bridge.ts";

const {
  Scene: s,
  Material: material,
  Medium: medium,
  Inclusions: inclusions,
} = layouts;

export function writeMaterials(
  u: Float32Array,
  model: Pick<Model, "tools" | "colors" | "colorMix" | "sublayers">,
  v: Pick<View, "materials" | "blend">,
  { colorMixMedium, stackColor }: ReturnType<typeof optics>,
) {
  if (v.materials.length > s.materialsCount)
    throw new RangeError("Too many scene materials");
  profiles.forEach((p, i) => {
    const base = s.inclusions + i * s.inclusionsStride;
    u.set([...rgb(p.color), p.diameter], base + inclusions.tint);
    u.set(
      [p.density, p.variation, p.opacity, p.softness],
      base + inclusions.distribution,
    );
  });
  v.materials.forEach((m, i) => {
    const profile = v.blend ? mixingProfile(model, i, m) : undefined;
    const base = s.materials + i * s.materialsStride;
    const tint = profile?.color ?? m.color;
    u.set([...rgb(tint), m.rough / 100], base + material.tint);
    u.set(
      [
        m.clear / 100,
        +m.silk,
        +m.particles,
        +m.glitter +
          (m.preset === presets.carbon.id ? 2 : 0) +
          (v.blend ? 4 : 0) +
          (profile ? 8 : 0),
      ],
      base + material.finish,
    );
    if (v.blend) {
      // Opaque ordinary filaments need a mixing estimate without making the surface transparent.
      const clear = m.clear || (m.preset === colorMixPreset ? 0 : 30);
      const { absorption, scattering } = colorMixMedium(
        tint,
        clear,
        profile?.reference,
        profile?.scatter,
      );
      const offset = s.media + i * s.mediaStride;
      u[offset + medium.blendTransmission] = clear / 100;
      u.set(absorption, offset + medium.absorption);
      u.set(scattering, offset + medium.scattering);
      u[offset + medium.scatterPerMM] = profile?.scatter ?? 0;
    }
  });
  if (v.blend && model.sublayers) {
    const { tools } = model;
    for (const [id, parts] of model.sublayers) {
      const slots = parts.map((p) => tools.indexOf(p.tool));
      if (slots.includes(-1)) continue;
      if (id < 0 || id + 1 >= s.stacksCount)
        throw new RangeError("Invalid scene stack");
      u.set(stackColor(u, slots, parts), s.stacks + (id + 1) * s.stacksStride);
    }
  }
}
