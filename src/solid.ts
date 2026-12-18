import type { Manifold, ManifoldToplevel } from "manifold-3d";
import occtUrl from "occt-import-js/dist/occt-import-js.wasm?url";

import { paintLookup, type Paint } from "./paint.ts";
import { Palette } from "./palette.ts";
import type { Model } from "./path.ts";

const maxFaces = 4_000_000;
const tooLarge = "Model exceeds 4 million triangles.";
const invalid = "Cannot slice this mesh. Check for open or overlapping faces.";

type Slicer = ReturnType<typeof import("./bridge.ts").slicer>;
function mesh(
  core: Slicer,
  api: ManifoldToplevel,
  vertices: ArrayLike<number>,
  {
    faces,
    patch = false,
    spiralVase = false,
    repair = !faces,
  }: {
    repair?: boolean;
    faces?: number[];
    patch?: boolean;
    spiralVase?: boolean;
  },
): { body: Manifold; repair?: Model["repair"] } {
  const count = faces ? faces.length / 3 : vertices.length / 9;
  if (!count || !Number.isInteger(count)) throw Error(invalid);
  if (count > maxFaces) throw Error(tooLarge);
  const vertProperties =
    vertices instanceof Float32Array ? vertices : new Float32Array(vertices);
  if (
    !vertProperties.every(Number.isFinite) ||
    faces?.some(
      (i) => !Number.isInteger(i) || i < 0 || i >= vertices.length / 3,
    )
  )
    throw Error(invalid);
  const triVerts = faces
    ? new Uint32Array(faces)
    : new Uint32Array(count * 3).map((_, i) => i);
  const data = new api.Mesh({ numProp: 3, vertProperties, triVerts });
  const merged = data.merge();
  try {
    return { body: new api.Manifold(merged) };
  } catch (error) {
    if (
      (!repair && !patch) ||
      !(error instanceof api.ManifoldError) ||
      error.code !== "NotManifold"
    )
      throw Error(invalid);
    const indices = triVerts.slice();
    for (let i = 0; i < merged.mergeFromVert.length; i++)
      indices[merged.mergeFromVert[i]] = merged.mergeToVert[i];
    const fixed = core.repair(vertProperties, indices, spiralVase, patch);
    return {
      body: mesh(core, api, fixed.positions, { repair: false }).body,
      repair: fixed.kind,
    };
  }
}

type FuzzySkin = {
  mode: "external" | "all";
  spacing: number;
  thickness: number;
};
export type Volume = {
  body: Manifold;
  tool: number;
  paint?: Paint;
  fuzzy?: FuzzySkin;
};

export async function solid(
  core: Slicer,
  api: ManifoldToplevel,
  bytes: Uint8Array,
  name: string,
  spiralVase: boolean,
  mtl: string,
) {
  const single = (body: Manifold, repair?: Model["repair"]) => ({
    repair,
    palette: new Palette(),
    volumes: [{ body, tool: 0 }],
  });
  const kind = ["stl", "obj", "3mf"].indexOf(
    name.split(".").at(-1)!.toLowerCase(),
  );
  if (kind >= 0) {
    const { groups, volumes, colors, mixing } = core.geometry(bytes, kind, mtl);
    const palette = Palette.fromMesh(colors, mixing);
    let repair: Model["repair"];
    const solids: Volume[] = volumes.map(({ tool, fuzzy }, index) => {
      const { meshes, positions, tools } = groups[index];
      const parts = meshes.map((vertices) => {
        const part = mesh(core, api, vertices, {
          spiralVase,
          repair: kind !== 2,
          patch: kind === 2,
        });
        repair ??= part.repair;
        return part.body;
      });
      return {
        body: parts.length === 1 ? parts[0] : api.Manifold.union(parts),
        tool,
        fuzzy: fuzzy
          ? {
              mode: fuzzy.all ? "all" : "external",
              spacing: fuzzy.spacing,
              thickness: fuzzy.thickness,
            }
          : undefined,
        paint:
          positions && tools ? paintLookup(positions, tools, tool) : undefined,
      };
    });
    return { palette, volumes: solids, repair };
  }
  const { default: init } = await import("occt-import-js");
  const occt = await init({ locateFile: () => occtUrl });
  const result = occt.ReadStepFile(bytes, {
    linearUnit: "millimeter",
    linearDeflectionType: "absolute_value",
    linearDeflection: 0.03,
    angularDeflection: 0.3,
  });
  if (!result.success || !result.meshes.length)
    throw Error("No solids found in STEP file.");
  if (
    result.meshes.reduce((n, m) => n + m.index.array.length / 3, 0) > maxFaces
  )
    throw Error(tooLarge);
  return single(
    api.Manifold.union(
      result.meshes.map(
        (m) =>
          mesh(core, api, m.attributes.position.array, { faces: m.index.array })
            .body,
      ),
    ),
  );
}
