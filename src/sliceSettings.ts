import config from "./slicing.json" with { type: "json" };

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
export const { nozzles, minLayerHeight, skinLayers } = config;
const steps = config.heightStepsPerMm;
export const layerStep = 1 / steps;
const pattern = infillPatterns.find(
  (name) => name === config.defaults.infillPattern,
);
if (!pattern) throw Error("Invalid default infill pattern.");
export const defaults: SliceSettings = {
  ...config.defaults,
  infillPattern: pattern,
};

export function maxLayerHeight(nozzle: number) {
  return Math.floor(nozzle * (config.maxLayerHeightRatio * steps)) / steps;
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
    layerHeight < minLayerHeight ||
    layerHeight > max ||
    Math.round(layerHeight * steps) / steps !== layerHeight
  )
    return `Enter a layer height from ${minLayerHeight} to ${max.toFixed(2)} mm in ${layerStep} mm steps.`;
  if (typeof spiralVase !== "boolean") return "Invalid spiral vase setting.";
  if (!infillPatterns.includes(infillPattern)) return "Invalid infill pattern.";
  if (
    !Number.isInteger(infillDensity) ||
    infillDensity < 0 ||
    infillDensity > 100
  )
    return "Enter a whole infill percentage from 0 to 100.";
}
