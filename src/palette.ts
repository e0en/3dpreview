import { SaxesParser } from "saxes";

export class Palette {
  colors: string[] = [];
  mixes = new Map<number, (z: number) => number>();
  extruders: string[] = [];

  color(i: number, value: unknown, extruder = false) {
    const match = String(value)
      .trim()
      .match(/^#?([\da-f]{6})(?:[\da-f]{2})?$/i);
    if (match) (extruder ? this.extruders : this.colors)[i] = "#" + match[1];
  }
  set(values: unknown, extruder = false) {
    const list = typeof values === "string" ? values.split(/[;,]/) : values;
    if (!Array.isArray(list)) return;
    for (let i = 0; i < Math.min(255, list.length); i++) {
      this.color(i, list[i], extruder);
    }
  }

  comment(line: string) {
    const match = line.match(/^;\s*(extruder|filament)_colou?r\s*[:=](.*)$/i);
    if (match) this.set(match[2], match[1].toLowerCase() === "extruder");
  }

  resolve() {
    // AMS projects may have many filaments but just one physical nozzle color.
    if (
      this.extruders.length >= this.colors.length ||
      this.extruders.length > 1
    )
      this.extruders.forEach((color, i) => (this.colors[i] = color));
    return this.colors;
  }
}

export const spectrumSettings = "Metadata/Prusa_Slicer_full_spectrum.json";

// Each painted region uses one physical filament per layer. Carry fractional
// shares forward so 3:1 and three-way blends keep their ratios over time.
function layerSelector(parts: { extruder: number; ratio: number }[]) {
  const balance = parts.map(() => 0);
  let previousZ = -Infinity,
    selected = 0;
  return (z: number) => {
    if (z !== previousZ) {
      previousZ = z;
      selected = 0;
      for (let i = 0; i < parts.length; i++) {
        balance[i] += parts[i].ratio;
        if (balance[i] > balance[selected]) selected = i;
      }
      balance[selected]--;
    }
    return parts[selected].extruder - 1;
  };
}

function readSpectrum(data: Uint8Array, palette: Palette) {
  const settings = JSON.parse(new TextDecoder().decode(data));
  const physical = settings?.physical_extruders,
    virtual = settings?.virtual_extruders;
  const invalid = "Invalid 3MF paint data.";
  if (!Array.isArray(physical) || !Array.isArray(virtual)) throw Error(invalid);
  const ids = new Set<number>();
  for (const item of physical) {
    const id = item?.id;
    if (!Number.isInteger(id) || id < 1 || id > 255 || ids.has(id))
      throw Error(invalid);
    ids.add(id);
    palette.color(id - 1, item.color, true);
  }
  for (const item of virtual) {
    const id = item?.id,
      parts = item?.components;
    if (
      !Number.isInteger(id) ||
      id < 1 ||
      id > 255 ||
      ids.has(id) ||
      palette.mixes.has(id - 1) ||
      !Array.isArray(parts) ||
      !parts.length ||
      parts.length > physical.length ||
      parts.some(
        (p) =>
          !ids.has(p?.extruder) || !Number.isFinite(p.ratio) || p.ratio < 0,
      ) ||
      Math.abs(parts.reduce((s, p) => s + p.ratio, 0) - 1) > 0.0001
    )
      throw Error(invalid);
    palette.mixes.set(id - 1, layerSelector(parts));
  }
}

export const projectSettings = "Metadata/project_settings.config";
export const plateSettings = "Metadata/slice_info.config";
export const prusaSettings = "Metadata/Slic3r_PE.config";
export function projectPalette(
  files: Record<string, Uint8Array>,
  plate?: string,
) {
  const palette = new Palette();
  const decode = new TextDecoder();
  if (files[projectSettings]) {
    const settings = JSON.parse(decode.decode(files[projectSettings]));
    palette.set(settings.filament_colour);
  }
  if (files[prusaSettings])
    for (const line of decode.decode(files[prusaSettings]).split(/\r?\n/))
      palette.comment(line);
  const number = plate?.match(/plate_(\d+)\./i)?.[1];
  if (number && files[plateSettings]) {
    let active = false;
    const parser = new SaxesParser();
    parser.on("opentag", ({ name, attributes: a }) => {
      if (name === "plate") active = false;
      if (name === "metadata" && a.key === "index") active = a.value === number;
      if (
        active &&
        name === "filament" &&
        /^[1-9]\d{0,2}$/.test(a.id) &&
        +a.id <= 255
      ) {
        palette.color(+a.id - 1, a.color);
      }
    });
    parser.write(decode.decode(files[plateSettings])).close();
  }
  if (files[spectrumSettings]) readSpectrum(files[spectrumSettings], palette);
  return palette;
}
