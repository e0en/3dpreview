export const infillPatterns = [
  "Rectilinear",
  "Grid",
  "Aligned",
  "Triangles",
  "Stars",
  "Cubic",
  "Concentric",
  "Gyroid",
] as const;
export type SliceSettings = {
  nozzle: number;
  spiralVase: boolean;
  layerHeight: number;
  infillPattern: (typeof infillPatterns)[number];
  infillDensity: number;
};
export const nozzles = [0.25, 0.4, 0.6, 0.8];
export const defaults: SliceSettings = {
  nozzle: 0.4,
  spiralVase: false,
  layerHeight: 0.2,
  infillPattern: "Cubic",
  infillDensity: 15,
};

export function maxLayerHeight(nozzle: number) {
  return Math.floor(nozzle * 75) / 100;
}

export function settingsError({
  nozzle,
  layerHeight,
  spiralVase,
  infillPattern,
  infillDensity,
}: SliceSettings) {
  if (!nozzles.includes(nozzle)) return "Invalid nozzle diameter.";
  const max = maxLayerHeight(nozzle);
  if (
    layerHeight < 0.05 ||
    layerHeight > max ||
    Math.round(layerHeight * 100) / 100 !== layerHeight
  )
    return `Enter a layer height from 0.05 to ${max.toFixed(2)} mm in 0.01 mm steps.`;
  if (typeof spiralVase !== "boolean") return "Invalid spiral vase setting.";
  if (!infillPatterns.includes(infillPattern)) return "Invalid infill pattern.";
  if (
    !Number.isInteger(infillDensity) ||
    infillDensity < 0 ||
    infillDensity > 100
  )
    return "Enter a whole infill percentage from 0 to 100.";
}
