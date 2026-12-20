import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  Video,
  Share2,
  Copy,
  SquareDashed,
  Layers,
  RotateCcw,
  Download,
} from "lucide-react";
import { useTranslation } from "./i18n";
import { aspectLabel, fps, videoSize, standardSizes } from "./turntable";
import { PngExportError } from "./png";
import { prepareWatermark } from "./watermark";
import type { usePreview } from "./PreviewPanel";
import type { View } from "./material";
type Size = { width: number; height: number };
export type ExportProgress = {
  samples: number;
  signal: AbortSignal;
  update: (fraction: number) => void;
};
type VideoTarget = {
  draw: (state: View, output: CanvasRenderingContext2D) => void | Promise<void>;
  close?: () => void;
};
type ExportRenderer = {
  draw: (state: View) => unknown;
  exportPng: (
    state: View,
    size: Size | undefined,
    transparent: boolean,
    progress: ExportProgress,
  ) => Promise<Blob>;
  videoTarget: (size: Size, followLayer?: boolean) => VideoTarget;
  saveFile?: (blob: Blob, name: string) => Promise<void>;
};
export const renderWarning = "Never share renders as photos of prints.";
function download(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

export function useExportSession() {
  const [seconds, setSeconds] = useState(8);
  const recording = useRef<AbortController | null>(null);
  const exportDialog = useRef<HTMLDialogElement>(null);
  const [aspect, setAspect] = useState(1);
  const [nativeRatio, setNativeRatio] = useState("1:1");
  function updateExportSize(c: HTMLCanvasElement) {
    setAspect(c.clientWidth / c.clientHeight);
    setNativeRatio(aspectLabel(c.width, c.height));
  }
  return {
    seconds,
    setSeconds,
    recording,
    exportDialog,
    aspect,
    nativeRatio,
    updateExportSize,
    onResize(c: HTMLCanvasElement) {
      if (exportDialog.current?.open) updateExportSize(c);
    },
  };
}
export function usePreviewExport(
  preview: ReturnType<typeof usePreview>,
  session: ReturnType<typeof useExportSession>,
  gpu: RefObject<ExportRenderer | null>,
  basename: string,
  initialPngSamples = 0,
  samplingEnabled = true,
) {
  const { canvas, spin, liveAngle, state, wide, notify, model, busy, fatal } =
    preview;
  const { cancelRender, render } = preview.frames;
  const {
    seconds,
    setSeconds,
    recording,
    exportDialog,
    aspect,
    nativeRatio,
    updateExportSize,
  } = session;
  const cam = state.cam;
  const t = useTranslation();
  const [turntable, setTurntable] = useState(true);
  const [timelapse, setTimelapse] = useState(false);
  const [exportType, setExportType] = useState<"png" | "video" | null>(null);
  const [encodedVideo, setEncodedVideo] = useState<File | null>(null);
  const [sharing, setSharing] = useState(false);
  const png = exportType === "png";
  const [videoFocus, setVideoFocus] = useState(true);
  const [videoResolution, setVideoResolution] = useState("1280");
  const [transparent, setTransparent] = useState(false);
  const [pngSamples, setPngSamples] = useState(initialPngSamples);
  const [pngResolution, setPngResolution] = useState("native");
  const resolution = png ? pngResolution : videoResolution;
  const setResolution = png ? setPngResolution : setVideoResolution;
  const [fraction, setFraction] = useState<number | null>(null);
  const [exportError, setExportError] = useState("");
  const exportSizes = png
    ? [...standardSizes, { width: 3840, height: 2160 }]
    : standardSizes;
  const standard = exportSizes.find(
    ({ width, height }) => resolution === width + "x" + height,
  );

  const buildLayers = timelapse && state.layer > 1;
  const canExport = png || turntable || buildLayers;
  const canShare =
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function" &&
    (png || (encodedVideo && navigator.canShare({ files: [encodedVideo] })));
  function openExport(type: "png" | "video") {
    const az = liveAngle.current;
    spin(false);
    gpu.current?.draw(az === null ? state : { ...state, cam: { ...cam, az } });
    updateExportSize(canvas.current!);
    setExportError("");
    setVideoFocus(true);
    setExportType(type);
  }
  useLayoutEffect(() => {
    if (exportType) exportDialog.current?.showModal();
  }, [exportType]);
  async function shareExport(file: File) {
    if (!navigator.canShare({ files: [file] })) {
      setExportError("This file cannot be shared. Save it instead.");
      return;
    }
    setExportError("");
    setSharing(true);
    try {
      await navigator.share({ files: [file] });
      exportDialog.current?.close();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError"))
        setExportError("Sharing failed. Save the file instead.");
    } finally {
      setSharing(false);
    }
  }
  async function saveExport(action: "download" | "copy" | "share" | "encode") {
    const r = gpu.current;
    if (!r || recording.current) return;
    if (encodedVideo) {
      if (action === "share") return shareExport(encodedVideo);
      try {
        setSharing(true);
        await (r.saveFile ?? download)(encodedVideo, encodedVideo.name);
      } catch {
        setExportError("Unable to export. Check browser permissions.");
        return;
      } finally {
        setSharing(false);
      }
      exportDialog.current?.close();
      return;
    }
    if (!canvas.current || !canExport) return;
    const controller = new AbortController();
    recording.current = controller;
    const { signal } = controller;
    let videoTarget: VideoTarget | undefined;
    cancelRender();
    setFraction(0);
    setExportError("");
    try {
      if (png) {
        const image = r.exportPng(state, standard, transparent, {
          signal,
          samples: pngSamples,
          update: setFraction,
        });
        if (action === "copy") {
          // Keep the render session active if the clipboard rejects before the GPU finishes.
          const [rendered, copied] = await Promise.allSettled([
            image,
            navigator.clipboard.write([
              new ClipboardItem({ "image/png": image }),
            ]),
          ]);
          if (rendered.status === "rejected") throw rendered.reason;
          if (copied.status === "rejected") throw copied.reason;
          signal.throwIfAborted();
          notify("Image copied.");
          exportDialog.current?.close();
        } else {
          const blob = await image;
          signal.throwIfAborted();
          const name = basename + ".png";
          if (action === "share") {
            await shareExport(new File([blob], name, { type: blob.type }));
          } else {
            await (r.saveFile ?? download)(blob, name);
            exportDialog.current?.close();
          }
        }
        return;
      }
      const video = standard ?? videoSize(aspect, 1, +resolution);
      const target = r.videoTarget(
        video,
        buildLayers && videoFocus && !!state.lens?.enabled,
      );
      videoTarget = target;
      const { encodeVideo } = await import("./video");
      await prepareWatermark();
      const result = await encodeVideo(
        video,
        { turntable, timelapse: buildLayers, az: cam.az, layer: state.layer },
        seconds,
        signal,
        (output, { az, layer }) =>
          target.draw(
            {
              ...state,
              lens: videoFocus ? state.lens : undefined,
              layer,
              cam: { ...cam, az },
            },
            output,
          ),
        setFraction,
      );
      signal.throwIfAborted();
      const suffix =
        (turntable ? "-turntable" : "") + (buildLayers ? "-timelapse" : "");
      setEncodedVideo(
        new File([result.blob], basename + suffix + result.extension, {
          type: result.blob.type,
        }),
      );
    } catch (e) {
      if (signal.aborted) exportDialog.current?.close();
      else if (e instanceof PngExportError) setExportError(e.message);
      else if (action === "copy")
        setExportError("Could not copy the image. Save the PNG instead.");
      else if (png)
        setExportError("Unable to export. Check browser permissions.");
      else
        setExportError(e instanceof Error ? e.message : "Video export failed.");
    } finally {
      videoTarget?.close?.();
      recording.current = null;
      setFraction(null);
      render(false);
    }
  }
  function closeExport() {
    if (sharing) return;
    if (recording.current) recording.current.abort();
    else exportDialog.current?.close();
  }

  const videoButton = (
    <button
      className={wide ? undefined : "primary"}
      title={t("Export video")}
      aria-label={t("Export video")}
      aria-haspopup="dialog"
      disabled={!model || busy || !!fatal}
      onClick={() => openExport("video")}
    >
      <Video />
      {!wide && <span>{t("Export video")}</span>}
    </button>
  );
  const save = {
    title: t("Save watermarked PNG.") + " " + t(renderWarning),
    "aria-description": t(renderWarning),
    "aria-haspopup": "dialog",
    disabled: !model || busy || !!fatal,
    onClick: () => openExport("png"),
  } as const;
  const exportModal = (
    <dialog
      className="slice-dialog export-dialog"
      ref={exportDialog}
      onClose={() => {
        setEncodedVideo(null);
        setExportType(null);
      }}
      aria-labelledby="export-title"
      onCancel={(e) => {
        e.preventDefault();
        closeExport();
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <h2 id="export-title">{png ? t("Save PNG") : t("Export video")}</h2>
      {encodedVideo && (
        <p role="status">
          {t("Encoding complete")} · {encodedVideo.name}
        </p>
      )}
      <div hidden={!!encodedVideo}>
        {!png && (
          <>
            <button
              className="row switch"
              role="switch"
              aria-checked={turntable}
              disabled={fraction !== null}
              onClick={() => setTurntable(!turntable)}
            >
              <RotateCcw /> {t("Turntable")} <i />
            </button>
            <button
              className="row switch"
              role="switch"
              aria-checked={buildLayers}
              disabled={fraction !== null || state.layer < 2}
              onClick={() => setTimelapse(!timelapse)}
            >
              <Layers /> {t("Timelapse")} <i />
            </button>
            <p aria-live="polite">
              {buildLayers
                ? turntable
                  ? t(
                      "Rotate 360° while building from layer 1 to layer {layer}.",
                    ).replace("{layer}", String(state.layer))
                  : t(
                      "Build from layer 1 to layer {layer} with a fixed camera.",
                    ).replace("{layer}", String(state.layer))
                : turntable
                  ? t(
                      "One seamless 360° turn. Enable repeat in your player to loop the video.",
                    )
                  : t("Select at least one animation to export.")}
              {buildLayers &&
                state.lens?.enabled &&
                videoFocus &&
                t(" Focus follows the layer being printed.")}
              {state.layer < 2 &&
                t(" Select layer 2 or higher to enable Timelapse.")}
            </p>
            {state.lens?.enabled && (
              <button
                className="row switch"
                role="switch"
                aria-checked={videoFocus}
                disabled={fraction !== null}
                onClick={() => setVideoFocus(!videoFocus)}
              >
                {t("Depth of field")}
                <i />
              </button>
            )}
            <label className="row">
              {t("Duration")}
              <select
                value={seconds}
                disabled={fraction !== null}
                onChange={(e) => setSeconds(+e.target.value)}
              >
                {[4, 8, 12, 20].map((n) => (
                  <option key={n} value={n}>
                    {n} {t("s")}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <label className="row">
          {t("Resolution")}
          <select
            value={resolution}
            disabled={fraction !== null}
            onChange={(e) => setResolution(e.target.value)}
          >
            {png ? (
              <option value="native">
                {t("Original size")} ({nativeRatio})
              </option>
            ) : (
              <optgroup label={t("Current aspect ratio")}>
                {[720, 1280, 1920].map((n) => {
                  const { width, height } = videoSize(aspect, 1, n);
                  return (
                    <option key={n} value={n}>
                      {width} × {height} ({aspectLabel(width, height)})
                    </option>
                  );
                })}
              </optgroup>
            )}
            <optgroup label={t("Standard sizes")}>
              {exportSizes.map(({ width, height }) => {
                const id = width + "x" + height;
                return (
                  <option key={id} value={id}>
                    {width} × {height} ({aspectLabel(width, height)})
                  </option>
                );
              })}
            </optgroup>
          </select>
        </label>
        {png && (
          <label className="row">
            {t("Quality")}
            <select
              value={pngSamples}
              disabled={fraction !== null || !samplingEnabled}
              onChange={(e) => setPngSamples(+e.target.value)}
            >
              <option value={0}>{t("Automatic")}</option>
              <option value={1}>{t("Fast")} (1×)</option>
              <option value={4}>4×</option>
              <option value={16}>16×</option>
              <option value={64}>{t("Maximum")} (64×)</option>
              {![0, 1, 4, 16, 64].includes(initialPngSamples) && (
                <option value={initialPngSamples}>{initialPngSamples}×</option>
              )}
            </select>
          </label>
        )}
        {png && (
          <button
            className="row switch"
            role="switch"
            aria-checked={transparent}
            disabled={fraction !== null}
            onClick={() => setTransparent(!transparent)}
          >
            <SquareDashed /> {t("Transparent background")} <i />
          </button>
        )}
        {standard && (
          <p>
            {t(
              "Center and zoom stay fixed. A different aspect ratio may crop or reveal more of the scene.",
            )}
          </p>
        )}
        {png ? (
          <p>
            {t("Save watermarked PNG.")} {t(renderWarning)}
          </p>
        ) : (
          <p>
            {t("Watermarked ·")} {fps}{" "}
            {t("fps · MP4 or WebM depending on your browser.")}
          </p>
        )}
        {fraction !== null && !sharing && (
          <div role="status">
            <progress value={fraction} aria-label={t("Export progress")} />{" "}
            {png
              ? t("Rendering") + " " + Math.floor(fraction * 100) + "%"
              : t("Encoding") + " " + Math.floor(fraction * 100) + "%"}
          </div>
        )}
        {png &&
          typeof navigator.clipboard?.write === "function" &&
          typeof ClipboardItem !== "undefined" && (
            <button
              className="outline copy-image"
              disabled={fraction !== null}
              onClick={() => saveExport("copy")}
            >
              <Copy />
              {t("Copy image")}
            </button>
          )}
      </div>
      {exportError && <p role="alert">{t(exportError)}</p>}
      <div className="row actions">
        <button className="reset" disabled={sharing} onClick={closeExport}>
          {t("Cancel")}
        </button>
        {!png && !encodedVideo ? (
          <button
            className="primary"
            disabled={fraction !== null || !canExport}
            onClick={() => saveExport("encode")}
          >
            <Video />
            {t("Start encoding")}
          </button>
        ) : (
          <>
            <button
              className={canShare ? "outline" : "primary"}
              disabled={sharing || fraction !== null}
              onClick={() => saveExport("download")}
            >
              <Download />
              {t("Download")}
            </button>
            {canShare && (
              <button
                className="primary"
                disabled={sharing || fraction !== null}
                onClick={() => saveExport("share")}
              >
                <Share2 />
                {t("Share")}
              </button>
            )}
          </>
        )}
      </div>
    </dialog>
  );
  return { exportModal, exportType, save, videoButton };
}
