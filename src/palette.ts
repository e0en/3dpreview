import { SaxesParser } from "saxes";

export class Palette {
  colors: string[] = [];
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
  return palette;
}
