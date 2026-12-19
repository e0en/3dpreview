import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

// Compile the same print passes as WebGPU. The motion pipeline never uses
// storage-buffer optics. Naga drops those branches when resolving overrides.
export function motionShaders(root) {
  const temp = mkdtempSync(join(root, "build/orbit-"));
  try {
    const source = ["scene", "normals", "print", "layers"]
      .map((name) => readFileSync(join(root, `src/${name}.wgsl`), "utf8"))
      .join("\n")
      .replaceAll("COLUMN_WIDTH", "768u")
      .replaceAll("arrayLength(&columns)", "0u")
      .replace(/columns\[[^\]]+\]/g, "0u")
      .replace(
        "countOneBits(*seen)==1u",
        "(*seen!=0u && (*seen & (*seen-1u))==0u)",
      )
      .replace(
        /override (useTransmission|useColorMix):bool = true;/g,
        "override $1:bool = false;",
      )
      // ES depth textures return a vec4 from texelFetch.
      .replaceAll("texture_depth_2d", "texture_2d<f32>")
      .replace(
        /textureLoad\((surface|orbitDepth),([^;]+?),0\)/g,
        "textureLoad($1,$2,0).x",
      );
    const file = join(temp, "print.wgsl");
    writeFileSync(file, source);
    function compile(name, stage = "frag") {
      const output = join(temp, name + "." + stage);
      execFileSync("naga", [
        "--compact",
        "--profile",
        "es300",
        "--entry-point",
        name,
        file,
        output,
      ]);
      return readFileSync(output, "utf8");
    }
    const shaders = {
      path: compile("path", "vert"),
      screen: compile("screen", "vert"),
      normal: compile("surfaceNormal"),
      shade: compile("shade"),
      floor: compile("floorColor"),
      reflection: compile("reflectionColor"),
      horizontal: compile("blurReflection"),
      resolve: compile("resolveOrbit"),
    };
    writeFileSync(
      file,
      source.replace("verticalBlur:bool = false", "verticalBlur:bool = true"),
    );
    return { ...shaders, vertical: compile("blurReflection") };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
