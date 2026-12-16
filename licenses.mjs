import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
const libraries = [
  "react",
  "react-dom",
  "scheduler",
  "lucide-react",
  "@fontsource-variable/inter",
  "fflate",
  "manifold-3d",
  "mediabunny",
  "three",
  "three-mesh-bvh",
  "xmlchars",
  "@chestnutlabs/gcode-bgcode",
  "@chestnutlabs/gcode-containers",
  "@chestnutlabs/toolpath-core",
];
const licenses = libraries.map(
  (n) => n + "\n" + readFileSync("node_modules/" + n + "/LICENSE", "utf8"),
);
licenses.push("saxes\n" + readFileSync("assets/saxes-LICENSE", "utf8"));
for (const lib of ["occt-import-js", "occt"])
  licenses.push(
    lib +
      "\n" +
      readFileSync(
        "node_modules/occt-import-js/dist/license." + lib + ".txt",
        "utf8",
      ),
  );
for (const file of ["heatshrink", "meatpack"]) {
  licenses.push(
    readFileSync(
      "node_modules/@chestnutlabs/gcode-bgcode/dist/" + file + ".js",
      "utf8",
    ).split("*/")[0] + "*/",
  );
}
licenses.push(readFileSync("assets/OCCT_LGPL_EXCEPTION.txt", "utf8"));
licenses.unshift(`3D Print Preview uses Open CASCADE Technology 7.6.1 and occt-import-js 0.0.23
for STEP import. Corresponding sources and build instructions: /source/

Mediabunny (MPL 2.0) source: https://registry.npmjs.org/mediabunny/-/mediabunny-${JSON.parse(readFileSync("node_modules/mediabunny/package.json", "utf8")).version}.tgz

Oak veneer texture by Jenelle van Heerden (Poly Haven, CC0).

Twist Vase: generated procedurally by this app (src/demo.ts).

3DBenchy by CreativeTools, designed by Daniel Norée (CC0 1.0).
Sliced locally with PrusaSlicer 2.9.8 for preview. Use the original STL for benchmarking.
https://www.3dbenchy.com/license/
https://creativecommons.org/publicdomain/zero/1.0/

Benchy · INDX 8T: independently painted from the CC0 STL and sliced locally
with PrusaSlicer 2.9.8 for the CORE One INDX. Preview only.

Color scheme inspired by Prusa Research’s INDX demonstration.

Gridfinity Bin: original model by the project author, based on Zack Freedman’s
Gridfinity system. Preview only.

This independent project is not affiliated with or endorsed by Prusa Research or Printables.`);
copyFileSync("LICENSE", "public/agpl.txt");
writeFileSync("public/licenses.txt", licenses.join("\n\n"));
