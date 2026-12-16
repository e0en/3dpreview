export const demos = [
  {
    id: "twist-vase",
    name: "Twist Vase",
    path: null,
    credit: "Generated in the app from a twisted vase profile.",
  },
  {
    id: "benchy",
    name: "3DBenchy",
    path: "/benchy.bgcode",
    credit:
      "Daniel Norée, CreativeTools (CC0). Sliced locally with PrusaSlicer.",
  },
  {
    id: "benchy-indx-8t",
    name: "Benchy · INDX 8T",
    path: "/benchy-indx-8t.bgcode",
    credit:
      "3DBenchy by Daniel Norée, CreativeTools (CC0). Painted and sliced independently, with colors inspired by Prusa Research’s INDX demo.",
  },
  {
    id: "gridfinity",
    name: "Gridfinity Bin",
    path: "/gridfinity-bin.gcode",
    credit:
      "Modeled by the project author using Zack Freedman’s Gridfinity system.",
  },
] as const;
export type Demo = (typeof demos)[number];

// A twisted, scalloped vessel in millimetres. The demo uses the file import path.
export function vase() {
  const lines = ["G90", "M83", ";WIDTH:0.58", ";HEIGHT:0.25"];
  let x = 0,
    y = 0;
  for (let layer = 1; layer <= 256; layer++) {
    const t = layer / 256;
    lines.push(";LAYER_CHANGE", "G1 Z" + layer * 0.25);
    const radius =
      17 +
      9 * Math.sin(Math.PI * t ** 0.8) ** 1.3 -
      3.7 * Math.sin(2 * Math.PI * (t - 0.56));
    for (let wall = 0; wall < 3; wall++) {
      lines.push(wall === 0 ? ";TYPE:External perimeter" : ";TYPE:Perimeter");
      for (let i = 0; i <= 240; i++) {
        const a = (i * Math.PI) / 120;
        const r = radius + 1.55 * Math.cos(15 * a - t * 17) - wall * 0.52;
        const u = r * Math.cos(a),
          v = r * Math.sin(a);
        lines.push(
          (i ? "G1" : "G0") +
            " X" +
            u.toFixed(3) +
            " Y" +
            v.toFixed(3) +
            (i ? " E" + (0.055 * Math.hypot(u - x, v - y)).toFixed(4) : ""),
        );
        x = u;
        y = v;
      }
    }
  }
  return lines.join("\n");
}
