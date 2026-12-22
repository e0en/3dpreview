export type OpenFile = { file: File; handle?: FileSystemFileHandle };
type LinkedFile = {
  handle: FileSystemFileHandle;
  size: number;
  lastModified: number;
};
export type FileLinks = { model: LinkedFile; mtl?: LinkedFile };
export type SliceSource =
  { source: File; mtl?: File; links?: never } | { links: FileLinks };

function link({ file, handle }: OpenFile): LinkedFile | undefined {
  if (handle)
    return { handle, size: file.size, lastModified: file.lastModified };
}

export function modelFiles(model: OpenFile, material?: OpenFile) {
  const source = link(model);
  const mtl = material && link(material);
  return {
    source: model.file,
    mtl: material?.file,
    links: source && (!material || mtl) ? { model: source, mtl } : undefined,
  };
}

type PickerWindow = Window & {
  showOpenFilePicker?: (options: {
    multiple: boolean;
    types: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle[]>;
};

export async function pickFiles() {
  const browser = window as PickerWindow;
  if (!browser.showOpenFilePicker) return;
  const handles = await browser.showOpenFilePicker({
    multiple: true,
    types: [
      {
        description: "3DPreview",
        accept: {
          "application/octet-stream": [
            ".stl",
            ".obj",
            ".mtl",
            ".step",
            ".stp",
            ".3mf",
            ".gcode",
            ".bgcode",
          ],
        },
      },
    ],
  });
  return Promise.all(
    handles.map(async (handle) => ({ file: await handle.getFile(), handle })),
  );
}

type DropItem = DataTransferItem & {
  getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
};

export function droppedFiles(data: DataTransfer) {
  // Start all handle requests before the drop event returns.
  const items = Array.from(data.items).filter((item) => item.kind === "file");
  return Promise.all(
    Array.from(data.files, async (file, i): Promise<OpenFile> => {
      const item: DropItem = items[i];
      try {
        const handle = await item?.getAsFileSystemHandle?.();
        if (handle?.kind === "file" && handle.name === file.name)
          return { file, handle: handle as FileSystemFileHandle };
      } catch {
        // Synthetic drops and some browsers only provide File objects.
      }
      return { file };
    }),
  );
}

async function readFile({ handle }: LinkedFile, request: boolean) {
  const entry = handle as FileSystemFileHandle & {
    queryPermission?: () => Promise<PermissionState>;
    requestPermission?: () => Promise<PermissionState>;
  };
  if (
    entry.queryPermission &&
    (await entry.queryPermission()) !== "granted" &&
    (!request || (await entry.requestPermission?.()) !== "granted")
  )
    throw new DOMException("Read access denied", "NotAllowedError");
  return handle.getFile();
}

export async function readOriginal(links: FileLinks, request: boolean) {
  const [source, mtl] = await Promise.all([
    readFile(links.model, request),
    links.mtl && readFile(links.mtl, request),
  ]);
  return modelFiles(
    { file: source, handle: links.model.handle },
    mtl && { file: mtl, handle: links.mtl?.handle },
  );
}

function changed(a: LinkedFile, b: File) {
  return a.lastModified !== b.lastModified || a.size !== b.size;
}

export async function sourceStatus(links: FileLinks) {
  try {
    const { source, mtl } = await readOriginal(links, false);
    if (
      changed(links.model, source) ||
      (links.mtl && mtl && changed(links.mtl, mtl))
    )
      return "Source file changed.";
    return "";
  } catch (error) {
    return fileError(error);
  }
}

export function fileError(error: unknown) {
  return error instanceof DOMException && error.name === "NotAllowedError"
    ? "Read access required. Select Reslice to try again."
    : "Source file unavailable. Open the file again.";
}
