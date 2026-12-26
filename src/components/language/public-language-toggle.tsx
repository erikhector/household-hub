"use client";

import { format } from "@/lib/i18n/format";
import { useLocaleToggle } from "@/components/language/use-locale-toggle";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import type { Locale } from "@/lib/i18n/locales";

// The logged-out counterpart of the sidebar / More-menu language buttons,
// next to PublicThemeToggle in the legal footer: names the language in use
// ("Language: English", like those do since UX-51; a bare "Swedish" read as
// the current language) and a tap switches to the other. Reuses the same
// hook so the cookie is set by setLocaleAction. min-h-11 keeps the tap
// target at 44 px (DESIGN.md M3) even though the text is small. While the
// change is saving the button is disabled, dimmed and aria-busy (M5).
export function PublicLanguageToggle({
  locale,
  dict,
  requestFailed,
}: {
  locale: Locale;
  dict: Dictionary["language"];
  /** `errors.requestFailed`, for a change that never arrives (UX-225). */
  requestFailed: string;
}) {
  const { toggle, isPending } = useLocaleToggle(locale, requestFailed);
  const current = locale === "sv" ? dict.swedish : dict.english;

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={isPending}
      aria-busy={isPending}
      aria-label={`${dict.toggleLabel}: ${current}`}
      className="inline-flex min-h-11 items-center rounded-md px-3 text-xs font-medium hover:text-foreground hover:underline disabled:cursor-wait disabled:opacity-60"
    >
      {format(dict.current, { language: current })}
    </button>
  );
}
