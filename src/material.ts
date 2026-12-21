import mixProfiles from "../native/src/shared/colormix.json" with { type: "json" };
import type { Model } from "./path.ts";
import presets from "./presets.json" with { type: "json" };
export { presets };
// Button order is independent of the IDs in saved scenes and custom presets.
export const presetButtons: { id: number; color?: string }[] = [
  presets.pla,
  presets.matte,
  presets.glossy,
  presets.silk,
  presets.marble,
  presets.clear,
  presets.carbon,
  presets.galaxy,
];
const finishes = Object.values(presets).sort((a, b) => a.id - b.id);
export const names = finishes.map((p) => p.name);
export const colorMixPreset = presets.mix.id;
export const swatches = [
  "#EF663D",
  "#F6B83D",
  "#69A980",
  "#419DCF",
  "#4651AF",
  "#AA7ACC",
  "#E37494",
  "#F4F1E9",
  "#91959A",
  "#363B42",
];
export function material(preset = presets.pla.id, color = swatches[0]) {
  const p = finishes[preset];
  return {
    preset,
    color,
    rough: p.roughness,
    clear: "transmission" in p ? p.transmission : 0,
    silk: "silk" in p && p.silk,
    particles: "particles" in p && p.particles,
    glitter: "glitter" in p && p.glitter,
  };
}
export type Material = ReturnType<typeof material>;

const presetKeys = new Map(
  Object.entries(presets).map(([key, p]) => [p.id, key]),
);
export const colorBytes = (hex: string) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

export function renderMaterial(m: Material) {
  return {
    preset: presetKeys.get(m.preset),
    color: colorBytes(m.color),
    roughness: m.rough / 100,
    transmission: m.clear / 100,
    silk: m.silk,
    particles: m.particles,
    glitter: m.glitter,
  };
}

// Prusament PLA ColorMix, calibrated against the 5T cone photo in feeder-preview.
export const colorMix = mixProfiles.map(
  ({
    code,
    aliases,
    name,
    color,
    clear,
    reference = clear,
    scatter,
    roughness,
    glitter = false,
  }) => ({
    code,
    aliases,
    name,
    optics: { color, reference, scatter },
    settings: {
      ...material(colorMixPreset, color),
      clear,
      glitter,
      rough: roughness,
    },
  }),
);

// Tool numbers in BGCode are independent of the order of first extrusion.
export function detectColorMix(
  tools: number[],
  colors: string[],
  filename: string,
  settings: Record<string, string>,
) {
  const profiles = settings.filament_settings_id?.split(";") ?? [];
  const marked = /color[ _-]*mix|full[ _-]*spectrum/i;
  const order = filename
    .match(/(?:^|[^a-z])(cmy[wkgs]+)(?=[^a-z]|$)/i)?.[1]
    .toUpperCase();
  const explicit =
    !!order ||
    [
      filename,
      settings.printer_settings_id,
      settings.print_settings_id,
      ...profiles,
    ].some((v) => marked.test(v));
  const slots: Record<number, string> = {};
  for (const tool of tools) {
    const profile = profiles[tool] ?? "";
    const color = colors[tool]?.toUpperCase();
    const named =
      marked.test(profile) &&
      colorMix.find((p) =>
        profile.toLowerCase().includes(p.name.toLowerCase()),
      );
    const match =
      named ||
      colorMix.find(
        (p) => p.settings.color === color || p.aliases.includes(color),
      ) ||
      colorMix.find((p) => p.code === order?.[tool]);
    if (match) slots[tool] = match.code;
  }
  const codes = new Set(Object.values(slots));
  if (
    explicit ||
    (codes.has("C") &&
      codes.has("M") &&
      codes.has("Y") &&
      (codes.has("W") || codes.has("K")))
  )
    return slots;
}

// Full Spectrum uses display swatches for these physical filaments. Keep
// the project palette intact and resolve the optical preset only on import.
const spectrumSwatches: Record<string, string> = {
  "#D9D4C4": "W",
  "#3D3E3C": "K",
  "#3EC0FF": "C",
  "#FBEB7D": "Y",
};

export function importedMaterial(
  model: Pick<Model, "tools" | "colors" | "colorMix">,
  slot: number,
) {
  const tool = model.tools[slot];
  if (model.colorMix === "spectrum") {
    const color = model.colors[tool]?.toUpperCase();
    const match = colorMix.find(
      (p) =>
        p.code === spectrumSwatches[color] ||
        p.settings.color === color ||
        p.aliases.includes(color),
    );
    return match
      ? { ...match.settings }
      : material(
          presets.pla.id,
          model.colors[tool] || swatches[slot % swatches.length],
        );
  }
  const code = model.colorMix?.[tool];
  const preset = colorMix.find((p) => p.code === code)?.settings;
  const color =
    model.colors[tool] || preset?.color || swatches[slot % swatches.length];
  return preset ? { ...preset, color } : material(presets.pla.id, color);
}

// Prusa INDX 8T tool numbers differ from the order of first extrusion.
export const benchyMaterials = [
  material(presets.galaxy.id, presets.galaxy.color), // hull
  { ...material(presets.pla.id, "#C4C6CE"), glitter: true }, // deck
  material(presets.pla.id, "#FAF9F6"), // cargo box
  material(presets.pla.id, "#FF8B16"), // chimney and window frames
  material(presets.pla.id, "#FFEB08"), // gunwale and door trim
  material(presets.pla.id, "#F31A2B"), // roof
  material(presets.pla.id, "#0086DB"), // portholes
  material(presets.pla.id, "#68D638"), // cabin
];

export const floorKinds = {
  flat: 0,
  paper: 1,
  mat: 2,
  oak: 3,
  glass: 4,
  stone: 5,
} as const;

// A single draw can contain strands from every slot. Only omit effects absent from all slots.
export function shaderFeatures(
  materials: readonly Material[],
  blend: boolean,
  floor: keyof typeof floorKinds = "flat",
) {
  const transmitting = materials.some((m) => m.clear > 0);
  const patterned = floor === "mat" || floor === "oak" || floor === "stone";
  return {
    useTransmission: +transmitting,
    floorPattern:
      transmitting &&
      patterned &&
      materials.length === 1 &&
      !blend &&
      !materials[0].particles
        ? floorKinds[floor]
        : 0,
    useSilk: +materials.some((m) => m.silk),
    useParticles: +materials.some((m) => m.particles),
    useGlitter: +materials.some((m) => m.glitter),
    useColorMix: +blend,
    useCarbon: +materials.some((m) => m.preset === presets.carbon.id),
  };
}

export type CustomPreset = { name: string; settings: Material };
export function matches(a: Material, b: Material) {
  return (
    a.preset === b.preset &&
    a.color.toUpperCase() === b.color.toUpperCase() &&
    a.rough === b.rough &&
    a.clear === b.clear &&
    a.silk === b.silk &&
    a.particles === b.particles &&
    a.glitter === b.glitter
  );
}
function validMaterial(value: unknown): value is Material {
  if (!value || typeof value !== "object") return false;
  const m = value as Material;
  return (
    Number.isInteger(m.preset) &&
    !!names[m.preset] &&
    typeof m.color === "string" &&
    /^#[\da-f]{6}$/i.test(m.color) &&
    [m.rough, m.clear].every((n) => Number.isFinite(n) && n >= 0 && n <= 100) &&
    [m.silk, m.glitter, m.particles].every((b) => typeof b === "boolean")
  );
}
export function restoreMaterial(data: string | null) {
  if (!data) return;
  try {
    const value: unknown = JSON.parse(data);
    if (validMaterial(value)) return value;
  } catch {}
}
export function restorePresets(data: string | null): CustomPreset[] {
  if (!data) return [];
  try {
    const list = JSON.parse(data);
    if (Array.isArray(list))
      return list.filter(
        (p) =>
          typeof p?.name === "string" &&
          p.name.trim() &&
          validMaterial(p.settings),
      );
  } catch {}
  return [];
}
export const backgrounds = [
  { name: "Studio", color: "#EDEEEF", floor: "paper" },
  { name: "Ivory", color: "#F5EDDD", floor: "paper" },
  { name: "Sage", color: "#C1D1C4", floor: "paper" },
  { name: "Slate", color: "#A2B7CB", floor: "paper" },
  { name: "Charcoal", color: "#303239", floor: "paper" },
  { name: "Custom", color: null, floor: "flat" },
  { name: "Cutting mat", color: "#326050", floor: "mat" },
  { name: "Marble stone", color: "#AAA5A1", floor: "stone" },
  { name: "Glass", color: "#DCD9D0", floor: "glass" },
  { name: "Oak desk", color: "#BE966B", floor: "oak" },
] as const;
export function rgb(hex: string) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
}
export const camera = { az: -60, el: 22, zoom: 1, x: 0, y: 0 };
export const neutralLight = { temperature: 6500, intensity: 100 };

// Approximate blackbody colors in linear sRGB, sampled every 1000 K
// from 2500 K and balanced to leave the original studio probes at 6500 K.
const whitePoints = [
  [1.978, 0.784, 0.136],
  [1.5, 0.907, 0.391],
  [1.247, 0.961, 0.631],
  [1.096, 0.987, 0.834],
  [1, 1, 1],
  [0.934, 1.006, 1.136],
  [0.887, 1.009, 1.249],
  [0.851, 1.011, 1.342],
  [0.824, 1.011, 1.419],
];

export function lightGain({ temperature, intensity }: typeof neutralLight) {
  const position = (temperature - 2500) / 1000;
  const i = Math.min(Math.floor(position), whitePoints.length - 2);
  return whitePoints[i].map(
    (value, channel) =>
      (value + (whitePoints[i + 1][channel] - value) * (position - i)) *
      (intensity / 100),
  );
}

export type Lens = {
  enabled: boolean;
  blur: number;
  focus: number | "nearest";
};
export const defaultLens: Lens = {
  enabled: false,
  blur: 1.5,
  focus: "nearest",
};

export type View = typeof neutralLight & {
  lens?: Lens;
  cam: typeof camera;
  layer: number;
  materials: Material[];
  blend: boolean;
  bg: number;
  light: number;
  customColor: string;
  hidden: number;
  banana: boolean;
};

export function useDarkWatermark(pixels: Uint8ClampedArray) {
  let brightness = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const luma =
      0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
    brightness += luma * (pixels[i + 3] / 255);
  }
  return brightness > 140 * (pixels.length / 4);
}
