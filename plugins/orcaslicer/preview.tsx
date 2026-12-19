import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { useExportSession, usePreviewExport } from "../../src/PreviewExport";
import { LanguageProvider, useTranslation } from "../../src/i18n";
import { PreviewHeader } from "../../src/PreviewHeader";
import { PreviewPanel, usePreview } from "../../src/PreviewPanel";
import icon from "../../public/icon.svg?inline";
import "../../src/style.css";

import { nativePreview, targetSamples, type Slice } from "./native";

function Preview() {
  const t = useTranslation();
  const gpu = useRef<ReturnType<typeof nativePreview> | null>(null);
  const [model, setModel] = useState<Slice>();
  const [{ samples, total }, setProgress] = useState({
    samples: 0,
    total: targetSamples,
  });
  function progress(samples: number, settled = false) {
    setProgress({ samples, total: settled ? samples : targetSamples });
  }
  const session = useExportSession();
  const preview = usePreview({ gpu, model, ...session });
  const { save, videoButton, exportModal } = usePreviewExport(
    preview,
    session,
    gpu,
    "fdm-preview",
  );
  useLayoutEffect(() => progress(0), [preview.state]);
  useEffect(() => {
    const renderer = nativePreview(
      preview.canvas.current!,
      (slice) => {
        preview.frames.cancelRender();
        setModel(slice);
        progress(0);
        preview.show(slice);
      },
      progress,
      preview.notify,
      () => !!session.recording.current,
    );
    gpu.current = renderer;
    return () => {
      session.recording.current?.abort();
      renderer.destroy();
    };
  }, []);
  return (
    <main className={preview.wide ? "wide" : ""}>
      <PreviewHeader
        icon={icon}
        name="3DPreview"
        save={save}
        afterSave={!preview.wide && videoButton}
      />
      {exportModal}
      <PreviewPanel
        preview={preview}
        videoButton={videoButton}
        title={
          model && (
            <>
              {t(
                document.body.dataset.exported === "yes"
                  ? "Exported file"
                  : model.postProcessed
                    ? "Post-processed"
                    : "Latest slice",
              )}
              <small>{samples ? samples + " / " + total : "…"}</small>
            </>
          )
        }
      >
        {!model && !preview.message && (
          <div className="status">
            {t("Slice a plate in OrcaSlicer to start.")}
          </div>
        )}
      </PreviewPanel>
    </main>
  );
}
// Orca injects generic form styles before the page loads. Keep its theme
// variables, but let the shared stylesheet own control sizing and colors.
document.querySelector("style#orca-plugin-defaults")?.remove();

createRoot(document.getElementById("root")!).render(
  <LanguageProvider
    locale={
      document.body.dataset.exported === "yes"
        ? undefined
        : document.body.dataset.locale || "en"
    }
  >
    <Preview />
  </LanguageProvider>,
);
