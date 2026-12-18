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

export function sliceRules({
  send,
}: Pick<ReturnType<typeof import("./bridge.ts").slicer>, "send">) {
  function limits({ nozzle, layerHeight, infillDensity }: SliceSettings) {
    return send<{ max: number; message: string | null }>({
      op: "Limits",
      nozzle,
      height: layerHeight,
      density: infillDensity,
    });
  }
  return {
    maxLayerHeight(nozzle: number) {
      return limits({ ...defaults, nozzle }).max;
    },
    settingsError(settings: SliceSettings) {
      const { max, message } = limits(settings);
      if (message === "Invalid layer height.")
        return `Enter a layer height from ${minLayerHeight} to ${max.toFixed(2)} mm in ${layerStep} mm steps.`;
      if (message) return message;
      if (typeof settings.spiralVase !== "boolean")
        return "Invalid spiral vase setting.";
      if (!infillPatterns.includes(settings.infillPattern))
        return "Invalid infill pattern.";
    },
  };
}
