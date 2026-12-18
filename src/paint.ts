import { BufferAttribute, BufferGeometry, Vector3 } from "three";
import { MeshBVH } from "three-mesh-bvh";

export type PaintData = {
  positions: Float32Array;
  tools: Uint8Array;
  base: number;
  tree: ReturnType<typeof MeshBVH.serialize>;
};

export function restorePaint({ positions, tools, base, tree }: PaintData) {
  return paintLookup(positions, tools, base, tree);
}

export function paintLookup(
  positions: Float32Array,
  tools: Uint8Array,
  base: number,
  serialized?: PaintData["tree"],
) {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  const tree = serialized
    ? MeshBVH.deserialize(serialized, geometry, { setIndex: false })
    : new MeshBVH(geometry, { indirect: true });
  const point = new Vector3(),
    hit = { point: new Vector3(), distance: 0, faceIndex: 0 };
  const lookup = (x: number, y: number, z: number, depth: number) => {
    const nearest = tree.closestPointToPoint(point.set(x, y, z), hit, 0, depth);
    return nearest && nearest.distance <= depth
      ? tools[nearest.faceIndex]
      : base;
  };
  return Object.assign(lookup, {
    data: {
      positions,
      tools,
      base,
      tree: serialized ?? MeshBVH.serialize(tree, { cloneBuffers: false }),
    },
  });
}
export type Paint = ReturnType<typeof paintLookup> | undefined;
