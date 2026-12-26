import { createServerOnlyFn } from "@tanstack/react-start"
import { getRequest } from "@tanstack/react-start/server"
import { firstFrameSettings, type FirstFrameSettings } from "simetra/ui"
import { readSession, type PageSession } from "./auth"
import { journal } from "./journal"

// Усе, що імпортує `auth` і `pg`, не має потрапити в клієнтський граф: корінь
// кличе `pageSession` з `beforeLoad`. Компілятор Start прибирає з клієнтської
// збірки лише тіло `createServerOnlyFn`, тож експорт лише такої обгортки не тягне
// за собою `auth` і драйвер.

async function sessionOrNull(request: Request): Promise<PageSession | null> {
  const session = await readSession(request.headers)
  if (session === null || session.claims.is_anonymous !== false) return null
  return session
}

/**
 * Читання сесії в процесі (SSR): запит — сама навігація, у якої `Sec-Fetch-Site`
 * законно `none` чи `cross-site` (перехід за посиланням), тож правило
 * походження тут не застосовується. HTTP-шляху до сесії немає: клієнт її не
 * опитує, суб'єкта й ім'я він бере з дегідрованого стану.
 */
const readSessionInProcess = createServerOnlyFn(
  async (request: Request): Promise<PageSession | null> => {
    try {
      return await sessionOrNull(request)
    } catch (error) {
      journal().host("host.session", "error", undefined, error, request)
      return null
    }
  }
)

/** Те, що кличе серверна гілка `beforeLoad` кореня: сесія поточного запиту. */
export const pageSession = createServerOnlyFn(() =>
  readSessionInProcess(getRequest())
)

/** Тема, щільність і меню людини `subject` з cookie запиту: їх має вже перший HTML. */
export const pageSettings = createServerOnlyFn(
  (subject: string): FirstFrameSettings =>
    firstFrameSettings(getRequest().headers.get("cookie"), subject)
)
