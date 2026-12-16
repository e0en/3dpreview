import type { SliceSettings } from "./sliceSettings.ts";
import { read, limit } from "./path.ts";
import { demos, vase, type Demo } from "./demo.ts";

// Keep the file in this worker while the user chooses settings for an unsliced model.
function requestSettings() {
  return new Promise<SliceSettings>((resolve) => {
    self.onmessage = ({ data }) => resolve(data.settings);
    self.postMessage({ needsSettings: true });
  });
}

self.onmessage = async ({
  data: { file, plate, settings, demo, mtl },
}: {
  data: {
    file?: File;
    mtl?: File;
    demo?: Demo["id"];
    plate?: string;
    settings?: SliceSettings | null;
  };
}) => {
  try {
    const path = demos.find((d) => d.id === demo)?.path;
    if (!file && path) {
      const response = await fetch(path);
      if (!response.ok) throw Error("Cannot open the demo model.");
      file = new File([await response.blob()], path.slice(1));
    }
    if (file && file.size + (mtl?.size ?? 0) > limit)
      throw Error("File exceeds the 200 MiB limit.");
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
