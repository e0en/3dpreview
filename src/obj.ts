import { Matrix4, ShapeUtils, Vector2 } from "three";
import { Palette } from "./palette.ts";
import { surfacePaint } from "./paint.ts";

const invalid = "Invalid OBJ geometry.";

function* records(text: string) {
  for (const [line] of text.replace(/\\\r?\n/g, " ").matchAll(/[^\r\n]+/g)) {
    const record = line.split("#", 1)[0].trim();
    if (record) yield record.split(/\s+/);
  }
}

function diffuseColors(text: string) {
  const colors = new Map<string, string>();
  let name = "";
  for (const [key, ...values] of records(text)) {
    if (key === "newmtl") name = values.join(" ");
    if (name && key === "Kd" && values.length === 3) {
      const rgb = values.map(Number);
      if (rgb.every((c) => c >= 0 && c <= 1))
        colors.set(
          name,
          "#" +
            rgb
              .map((c) =>
                Math.round(c * 255)
                  .toString(16)
                  .padStart(2, "0"),
              )
              .join("")
              .toUpperCase(),
        );
    }
  }
  return colors;
}

// Project onto the plane with the largest signed area. Earcut always emits
// counterclockwise triangles, so restore the face's original winding.
function polygon(ids: number[], vertices: number[]) {
  const area = [0, 0, 0];
  for (let i = 0; i < ids.length; i++) {
    const a = 3 * ids[i],
      b = 3 * ids[(i + 1) % ids.length];
    for (let j = 0; j < 3; j++) {
      const k = (j + 1) % 3;
      area[j] +=
        vertices[a + j] * vertices[b + k] - vertices[b + j] * vertices[a + k];
    }
  }
  const x = area.map(Math.abs).indexOf(Math.max(...area.map(Math.abs))),
    y = (x + 1) % 3;
  if (!area[x]) throw Error(invalid);
  const points = ids.map(
    (i) => new Vector2(vertices[i * 3 + x], vertices[i * 3 + y]),
  );
  const triangles = ShapeUtils.triangulateShape(points, []);
  if (triangles.length !== ids.length - 2) throw Error(invalid);
  if (area[x] < 0) for (const triangle of triangles) triangle.reverse();
  return triangles;
}

export function parseObj(bytes: Uint8Array, mtl: string, maxFaces: number) {
  const vertices: number[] = [],
    faces: number[] = [],
    paint: number[] = [];
  const colors = diffuseColors(mtl),
    palette = new Palette();
  const slots = new Map<string, number>();
  let color = "";
  for (const [key, ...values] of records(new TextDecoder().decode(bytes))) {
    if (key === "v") {
      if (values.length < 3 || vertices.length >= 9 * maxFaces)
        throw Error(invalid);
      const xyz = values.slice(0, 3).map(Number);
      if (!xyz.every(Number.isFinite)) throw Error(invalid);
      vertices.push(...xyz);
    } else if (key === "usemtl") {
      color = colors.get(values.join(" ")) ?? "";
    } else if (key === "f") {
      const count = vertices.length / 3;
      const ids = values.map((value) => {
        const token = value.split("/", 1)[0];
        if (!/^[+-]?\d+$/.test(token)) throw Error(invalid);
        const i = +token < 0 ? count + +token : +token - 1;
        if (i < 0 || i >= count) throw Error(invalid);
        return i;
      });
      if (ids.at(-1) === ids[0]) ids.pop();
      if (ids.length < 3) throw Error(invalid);
      if (faces.length / 3 + ids.length - 2 > maxFaces)
        throw Error("Model exceeds 2 million triangles.");
      if (!slots.has(color)) {
        if (slots.size === 32) throw Error("Up to 32 filaments are supported.");
        if (color) palette.color(slots.size, color);
        slots.set(color, slots.size);
      }
      const tool = slots.get(color)!;
      if (ids.length === 3) {
        faces.push(ids[0], ids[1], ids[2]);
        paint.push(tool);
      } else
        for (const [a, b, c] of polygon(ids, vertices)) {
          faces.push(ids[a], ids[b], ids[c]);
          paint.push(tool);
        }
    }
  }
  if (!faces.length) throw Error(invalid);
  return {
    vertices,
    faces,
    palette,
    paint:
      slots.size > 1
        ? surfacePaint(
            [{ vertices, faces, paint, transform: new Matrix4() }],
            0,
          )
        : undefined,
  };
}
