import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { Languages } from "lucide-react";
import { saved, remember } from "./preferences";
import { korean } from "./ko";

const translations = { en: (text: string) => text, ko: korean };
type Choice = keyof typeof translations | "auto";
const Language = createContext({
  choice: "auto" as Choice,
  change: (_value: Choice) => {},
  t: translations.en,
});

export function LanguageProvider({
  children,
  locale = navigator.language,
}: {
  children: ReactNode;
  locale?: string;
}) {
  const [choice, setChoice] = useState<Choice>(() => {
    const value = saved("language");
    return value === "ko" || value === "en" ? value : "auto";
  });
  const language =
    choice === "auto" ? (/^ko([-_]|$)/i.test(locale) ? "ko" : "en") : choice;
  useLayoutEffect(() => {
    document.documentElement.lang = language;
  }, [language]);
  function change(value: Choice) {
    remember("language", value);
    setChoice(value);
  }
  return (
    <Language.Provider value={{ choice, change, t: translations[language] }}>
      {children}
    </Language.Provider>
  );
}

export function useTranslation() {
  return useContext(Language).t;
}

export function LanguagePicker() {
  const { choice, change, t } = useContext(Language);
  return (
    <label className="theme">
      <Languages />
      {t("Language")}
      <select
        aria-label={t("Language")}
        value={choice}
        onChange={(e) => change(e.target.value as Choice)}
      >
        <option value="auto">{t("Automatic")}</option>
        <option value="en" lang="en">
          English
        </option>
        <option value="ko" lang="ko">
          한국어
        </option>
      </select>
    </label>
  );
}
