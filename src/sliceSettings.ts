export type SliceSettings = { nozzle: number; layerHeight: number };
export const nozzles = [0.25, 0.4, 0.6, 0.8];
export const defaults: SliceSettings = { nozzle: 0.4, layerHeight: 0.2 };

export function maxLayerHeight(nozzle: number) {
  return Math.floor(nozzle * 75) / 100;
}

export function validSettings({ nozzle, layerHeight }: SliceSettings) {
  return (
    nozzles.includes(nozzle) &&
    layerHeight >= 0.05 &&
    layerHeight <= maxLayerHeight(nozzle) &&
    Math.round(layerHeight * 100) / 100 === layerHeight
  );
}
