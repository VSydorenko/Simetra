/** Результат прийняття для інтерфейсу: лише код відмови, без тексту сервера. */
export type AcceptResult = { ok: true } | { ok: false; code: string }

/**
 * Секрет запрошення з фрагмента адреси (`#<секрет>`). Фрагмент не йде на
 * сервер у запиті й не потрапляє в журнали проксі та `Referer` (спека запрошень §5).
 */
export function secretFromFragment(hash: string): string | undefined {
  const secret = hash.startsWith("#") ? hash.slice(1) : hash
  return secret === "" ? undefined : secret
}

export interface AcceptDeps {
  /** `location.hash` у момент дії користувача. */
  hash: () => string
  /** Server Function прийняття: секрет іде лише в її тілі. */
  call: (request: { data: { secret: string } }) => Promise<unknown>
  /** Прибрати фрагмент з адреси й історії після спроби. */
  clearFragment: () => void
}

/**
 * Дія користувача «Прийняти»: секрет читається тут, а не при рендері чи
 * завантаженні сторінки, тож без натискання нічого не відправляється.
 */
export async function acceptFromFragment(
  deps: AcceptDeps
): Promise<AcceptResult> {
  const secret = secretFromFragment(deps.hash())
  if (secret === undefined) return { ok: false, code: "invitation.invalid" }
  let response: unknown
  try {
    response = await deps.call({ data: { secret } })
  } catch {
    return { ok: false, code: "command.internal" }
  } finally {
    // Секрет відпрацював або марний: у адресній стрічці йому робити нічого
    deps.clearFragment()
  }
  const body = response as { ok?: unknown; code?: unknown } | null
  if (body?.ok === true) return { ok: true }
  return {
    ok: false,
    code: typeof body?.code === "string" ? body.code : "command.internal",
  }
}
