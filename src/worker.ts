import { parseCore, reuseModule } from "./core.ts";
import { memoryWarning } from "./memory.ts";
import type { SliceSettings } from "./sliceSettings.ts";
import { read, checkFileSize, rotationBounds } from "./path.ts";
import { demos, vase, type Demo } from "./demo.ts";

// Keep the file in this worker while the user chooses settings for an unsliced model.
function requestSettings() {
  return new Promise<SliceSettings>((resolve) => {
    self.onmessage = ({ data }) => resolve(data.settings);
    self.postMessage({ needsSettings: true });
  });
}

self.onmessage = async ({
  data,
}: {
  data:
    | import("./slice.ts").LayerTask
    | {
        file?: File;
        mtl?: File;
        demo?: Demo["id"];
        plate?: string;
        settings?: SliceSettings | null;
      };
}) => {
  try {
    if ("range" in data) {
      if (data.module) reuseModule(data.module);
      const { sliceRange } = await import("./slice.ts");
      const model = await sliceRange(data);
      self.postMessage(
        { model },
        {
          transfer: Array.isArray(model)
            ? []
            : (model?.chunks.map((c) => c.buffer) ?? []),
        },
      );
      return;
    }
    let { file, plate, settings, demo, mtl } = data;
    const path = demos.find((d) => d.id === demo)?.path;
    if (!file && path) {
      const response = await fetch(path);
      if (!response.ok) throw Error("Cannot open the demo model.");
      file = new File([await response.blob()], path.slice(1));
    }
    if (file) checkFileSize(file.name, file.size + (mtl?.size ?? 0));
    const bytes = file
      ? new Uint8Array(await file.arrayBuffer())
      : new TextEncoder().encode(vase());
    const result = await read(
      bytes,
      file?.name ?? "demo.gcode",
      plate,
      (progress) => self.postMessage({ progress }),
      settings === null ? requestSettings : settings,
      await mtl?.text(),
      memoryWarning(() => self.postMessage({ warning: true })),
      parseCore,
    );
    if ("model" in result)
      result.model.framing = rotationBounds(
        result.model,
        demo === "gridfinity",
      );
    self.postMessage(result, {
      transfer:
        "model" in result ? result.model.chunks.map((c) => c.buffer) : [],
    });
  } catch (e) {
    self.postMessage({
      error: e instanceof Error ? e.message : "Cannot read this file.",
    });
  }
};
