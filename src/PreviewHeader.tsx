import { useRef, type ReactNode, type ButtonHTMLAttributes } from "react";
import { Download, Settings, X } from "lucide-react";
import { ThemePicker } from "./PreviewControls";
import { LanguagePicker, useTranslation } from "./i18n";

export function PreviewHeader({
  icon,
  name,
  settingsContent,
  save,
  afterSave,
  children,
}: {
  icon: string;
  name: string;
  settingsContent?: (close: () => void) => ReactNode;
  save: ButtonHTMLAttributes<HTMLButtonElement>;
  afterSave?: ReactNode;
  children?: ReactNode;
}) {
  const t = useTranslation();
  const settings = useRef<HTMLDialogElement>(null);
  return (
    <header>
      <img src={icon} alt="" />
      <h1>{name}</h1>
      <button
        className="settings-button"
        aria-label={t("Settings")}
        title={t("Settings")}
        aria-haspopup="dialog"
        onClick={() => settings.current!.showModal()}
      >
        <Settings />
      </button>
      <dialog
        ref={settings}
        className="about-dialog app-settings"
        aria-labelledby="settings-title"
        onKeyDown={(e) => e.stopPropagation()}
      >
        <form method="dialog">
          <div className="row">
            <h2 id="settings-title">{t("Settings")}</h2>
            <button aria-label={t("Close")}>
              <X />
            </button>
          </div>
          <LanguagePicker />
          <ThemePicker />

          {settingsContent?.(() => settings.current!.close())}
        </form>
      </dialog>
      {children}
      <button className="primary" aria-label={t("Save PNG")} {...save}>
        <Download />
        <span>{t("Save PNG")}</span>
      </button>
      {afterSave}
    </header>
  );
}
