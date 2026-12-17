import profiles from "./materials.json" with { type: "json" };
export const names = [
  "PLA",
  "Matte",
  "Glossy",
  "Silk",
  "Galaxy",
  "Marble",
  "Clear",
  "Carbon Fiber",
];
export const presetColors: Record<string, string | undefined> = {
  Marble: "#C5BDB7",
  Clear: "#EFF9FF",
  "Carbon Fiber": "#363B42",
  Galaxy: "#20201F",
};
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
export function material(preset = 0, color = swatches[0]) {
  return {
    preset,
    color,
    rough: [
      45,
      88,
      23,
      27,
      profiles[1].roughness,
      profiles[0].roughness,
      14,
      70,
    ][preset],
    clear: preset === 6 ? 90 : preset === 5 ? profiles[0].transmission : 0,
    silk: preset === 3,
    particles: preset === 5,
    glitter: preset === 4,
  };
}
export type Material = ReturnType<typeof material>;

// Prusa INDX 8T tool numbers differ from the order of first extrusion.
export const benchyMaterials = [
  material(4, presetColors.Galaxy), // hull
  { ...material(0, "#C4C6CE"), glitter: true }, // deck
  material(0, "#FAF9F6"), // cargo box
  material(0, "#FF8B16"), // chimney and window frames
  material(0, "#FFEB08"), // gunwale and door trim
  material(0, "#F31A2B"), // roof
  material(0, "#0086DB"), // portholes
  material(0, "#68D638"), // cabin
];

// A single draw can contain strands from every slot. Only omit effects absent from all slots.
export function shaderFeatures(materials: readonly Material[]) {
  return {
    useTransmission: +materials.some((m) => m.clear > 0),
    useSilk: +materials.some((m) => m.silk),
    useParticles: +materials.some((m) => m.particles),
    useGlitter: +materials.some((m) => m.glitter),
    useCarbon: +materials.some((m) => m.preset === 7),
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

export type View = typeof neutralLight & {
  cam: typeof camera;
  layer: number;
  materials: Material[];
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
