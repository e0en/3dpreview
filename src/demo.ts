export const demos = [
  {
    id: "benchy",
    name: "3DBenchy",
    path: "/benchy.3mf",
    credit:
      "3DBenchy by Daniel Norée, CreativeTools (CC0). Simplified for preview.",
  },
  {
    id: "benchy-indx-8t",
    name: "Benchy · INDX 8T",
    path: "/benchy-indx-8t.bgcode",
    credit:
      "3DBenchy by Daniel Norée, CreativeTools (CC0). Painted and sliced independently, with colors inspired by Prusa Research’s INDX demo.",
  },
  {
    id: "twist-vase",
    name: "Twist Vase",
    path: null,
    credit: "Generated in the app from a twisted vase profile.",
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

// Cap both ends so the same solid works with and without spiral vase mode.
export function vase() {
  const sides = 240,
    rings = 64;
  const lines = ["v 0 0 0", "v 0 0 64"];
  for (let j = 0; j <= rings; j++) {
    const t = j / rings;
    const radius =
      17 +
      9 * Math.sin(Math.PI * t ** 0.8) ** 1.3 -
      3.7 * Math.sin(2 * Math.PI * (t - 0.56));
    for (let i = 0; i < sides; i++) {
      const a = (i * 2 * Math.PI) / sides;
      const r = radius + 1.55 * Math.cos(15 * a - t * 17);
      lines.push(
        `v ${(r * Math.cos(a)).toFixed(5)} ${(r * Math.sin(a)).toFixed(5)} ${t * 64}`,
      );
    }
  }
  for (let j = 0; j <= rings; j++) {
    const start = 3 + j * sides;
    for (let i = 0; i < sides; i++) {
      const a = start + i,
        b = start + ((i + 1) % sides);
      if (j === 0) lines.push(`f 1 ${b} ${a}`);
      if (j === rings) lines.push(`f 2 ${a} ${b}`);
      else lines.push(`f ${a} ${b} ${b + sides} ${a + sides}`);
    }
  }
  return lines.join("\n");
}
