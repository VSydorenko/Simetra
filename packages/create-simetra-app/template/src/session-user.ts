import type { FrameUser } from "simetra/shell"

/**
 * Хто ввійшов — для рядка користувача в рамці. Ім'я дає сесія, а не довідник
 * користувачів, якого людина може не мати права читати; порожнє — пошта. Лише
 * для екрана: у claims, журнал і адресу воно не йде
 * (`docs/architecture/host-template.md` «Рантайм даних на сервері й у браузері»).
 */
export function sessionUser(
  subject: string,
  { name, email }: { name?: unknown; email?: unknown }
): FrameUser | undefined {
  const shown = [name, email].find(
    (text): text is string => typeof text === "string" && text.trim() !== ""
  )
  return shown === undefined ? undefined : { subject, name: shown.trim() }
}
