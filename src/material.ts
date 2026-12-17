import type { Model } from "./path.ts";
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
  "Color mixing",
];
export const colorMixPreset = names.indexOf("Color mixing");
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
      16,
    ][preset],
    clear: preset === 6 ? 90 : preset === 5 ? profiles[0].transmission : 0,
    silk: preset === 3,
    particles: preset === 5,
    glitter: preset === 4,
  };
}
export type Material = ReturnType<typeof material>;

// Prusament PLA ColorMix, calibrated against the 5T cone photo in feeder-preview.
export const colorMix = [
  {
    code: "C",
    aliases: ["#00FFFF"],
    name: "Cyan",
    color: "#00BBD6",
    clear: 47,
    scatter: 2.64,
  },
  {
    code: "M",
    aliases: ["#FF0080", "#FF00FF"],
    name: "Magenta",
    color: "#DC00AE",
    clear: 45,
    scatter: 3.62,
  },
  {
    code: "Y",
    aliases: ["#FFFF00"],
    name: "Yellow",
    color: "#F6EC00",
    clear: 20,
    reference: 34,
    scatter: 10,
  },
  {
    code: "W",
    aliases: [],
    name: "White",
    color: "#FFFFFF",
    clear: 17,
    scatter: 10,
  },
  {
    code: "K",
    aliases: ["#000000", "#808080"],
    name: "Black",
    color: "#000001",
    clear: 0,
  },
  {
    code: "G",
    aliases: ["#FFFF80", "#FFD700"],
    name: "Gold Glitter",
    color: "#DDCAA9",
    clear: 55,
    scatter: 0.65,
    glitter: true,
  },
  {
    code: "S",
    aliases: ["#C0C0C0"],
    name: "Silver Glitter",
    color: "#A4A09F",
    clear: 55,
    scatter: 0.65,
    glitter: true,
  },
].map(
  ({
    code,
    aliases,
    name,
    color,
    clear,
    reference = clear,
    scatter = 1,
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
      rough: glitter ? 38 : 16,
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
      : material(0, model.colors[tool] || swatches[slot % swatches.length]);
  }
  const code = model.colorMix?.[tool];
  const preset = colorMix.find((p) => p.code === code)?.settings;
  const color =
    model.colors[tool] || preset?.color || swatches[slot % swatches.length];
  return preset ? { ...preset, color } : material(0, color);
}

// BGCode may use display primaries as tool identifiers. Keep the original
// swatch in the editor and only calibrate an unchanged, recognized alias.
export function mixingProfile(
  model: Pick<Model, "tools" | "colors" | "colorMix">,
  slot: number,
  m: Material,
) {
  if (m.preset !== colorMixPreset) return;
  const tool = model.tools[slot];
  const code =
    model.colorMix === "spectrum" ? undefined : model.colorMix?.[tool];
  const color = m.color.toUpperCase();
  return colorMix.find(
    (p) =>
      p.settings.color === color ||
      (m.color === model.colors[tool] &&
        p.code === code &&
        p.aliases.includes(color)),
  )?.optics;
}

// Invert a 1 mm Kubelka–Munk slab once per slot. Use the linear swatch as
// thick-layer reflectance and its relative tint for the transmitted light.
export function colorMixMedium(
  color: string,
  clear: number,
  reference = 0,
  scatter = 1,
) {
  const pigment = rgb(color).map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  const peak = Math.max(...pigment, 1e-6);
  const absorption = [];
  const scattering = [];
  // Match desktop bodyAlbedo at the catalogued transmission. Moving the
  // transparency slider changes optical depth without changing the dye.
  const k = reference > 0 && reference < 100 ? -Math.log(reference / 100) : 0;
  for (const channel of pigment) {
    const dye = Math.max(1e-6, channel / peak);
    const albedo = k ? (channel * k) / (k - Math.log(dye)) : channel;
    // A clipped display channel does not imply zero spectral transmission.
    const t = Math.max(1e-6, (clear / 100) * (k ? dye : Math.max(0.04, dye)));
    // Match desktop materialMedium. Scattering changes the reflected
    // fraction only for light that can travel through the pigment.
    const odds = scatter + t * (1 - albedo) * (1 - scatter);
    const r = Math.min(1, (scatter * albedo) / odds);
    const u = 1 - r * r;
    const b = Math.log(Math.max(1, (u + Math.hypot(u, 2 * r * t)) / (2 * t)));
    absorption.push((b * (1 - r)) / (1 + r));
    scattering.push(u < 0.001 ? 1 / t - 1 : (2 * r * b) / u);
  }
  return { absorption, scattering };
}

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
export function shaderFeatures(materials: readonly Material[], blend: boolean) {
  return {
    useTransmission: +materials.some((m) => m.clear > 0),
    useSilk: +materials.some((m) => m.silk),
    useParticles: +materials.some((m) => m.particles),
    useGlitter: +materials.some((m) => m.glitter),
    useColorMix: +blend,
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
