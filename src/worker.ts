import { encodePng } from "./bridge.ts";
import { parseCore, reuseModule, loadSlicer } from "./core.ts";
import { memoryWarning } from "./memory.ts";
import type { SliceSettings } from "./sliceSettings.ts";
import { read, checkFileSize } from "./path.ts";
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
    | { png: ImageData; module: WebAssembly.Module }
    | import("./slice.ts").LayerTask
    | {
        sharedCore?: boolean;
        file?: File;
        mtl?: File;
        demo?: Demo["id"];
        plate?: string;
        settings?: SliceSettings | null;
      };
}) => {
  try {
    if ("png" in data) {
      self.postMessage({ blob: encodePng(data.module, data.png) });
      return;
    }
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
    const core = data.sharedCore
      ? new Promise<WebAssembly.Module>((resolve) => {
          self.onmessage = ({ data }) => resolve(data.module);
        })
      : undefined;
    const { file, plate, settings, demo, mtl } = data;
    const path = demos.find((d) => d.id === demo)?.path;
    let bytes: Uint8Array;
    if (file) {
      checkFileSize(file.name, file.size + (mtl?.size ?? 0));
      bytes = new Uint8Array(await file.arrayBuffer());
    } else if (path) {
      const response = await fetch(path);
      if (!response.ok) throw Error("Cannot open the demo model.");
      bytes = new Uint8Array(await response.arrayBuffer());
    } else bytes = new TextEncoder().encode(vase());
    if (core) reuseModule(await core);
    const result = await read(
      bytes,
      file?.name ?? path?.slice(1) ?? "demo.gcode",
      plate,
      (progress) => self.postMessage({ progress }),
      settings === null ? requestSettings : settings,
      await mtl?.text(),
      memoryWarning(() => self.postMessage({ warning: true })),
      parseCore,
    );
    if ("model" in result)
      result.model.framing = (await loadSlicer()).rotationBounds(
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
