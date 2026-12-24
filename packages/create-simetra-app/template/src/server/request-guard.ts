// Єдиний вартовий запиту сервера шаблону
// (`docs/architecture/host-template.md` «Маршрути сигналів»,
// «Інваріанти» п. 2): `dataFn` і маршрути токенів
// сигналів проходять один і той самий порядок «походження → сесія → не анонім»,
// щоб правило не розійшлося між шляхами. Режим читання (Р-ПГ5Б-7) — той самий
// вартовий без правила походження, а не другий.
import {
  checkRequestOrigin,
  requestOriginOf,
  type RequestOrigin,
} from "simetra/server"
import { verifySession } from "./auth"
import { appOrigin } from "./config"
import { routeRefusal } from "./route-refusal"

type Claims = NonNullable<Awaited<ReturnType<typeof verifySession>>>

export type GuardResult =
  | { ok: true; claims: Claims; origin: RequestOrigin }
  | {
      ok: false
      /** Яка перевірка відмовила: `dataFn` перекладає це у свою відповідь. */
      reason: "origin" | "unauthenticated"
      /**
       * Відмова для HTTP-маршрутів (`route-refusal`): 403 походження, 401 без
       * сесії. Подію журналу видає перше читання.
       */
      response: Response
    }

function refused(
  request: Request,
  reason: "origin" | "unauthenticated"
): GuardResult {
  const status = reason === "origin" ? 403 : 401
  let response: Response | undefined
  return {
    ok: false,
    reason,
    // Відповідь будується при першому читанні: `dataFn` (з власною
    // подією відмови) і запрошення відповідають своїм конвертом, тож подія
    // `host.route-refusal` має з'явитися лише в маршруту, що цю відповідь віддає
    get response() {
      return (response ??= routeRefusal(request, status, reason))
    },
  }
}

/** Options of `guardRequest`. */
export interface GuardOptions {
  /**
   * The raw request envelope for the origin rule (`dataFn`); token routes
   * have none, and the HTTP branch of the rule does not read it.
   */
  envelope?: unknown
  /**
   * `read` checks only a non-anonymous session, without the origin rule, and
   * reads it with `disableRefresh`. Only for `GET` of a file: a direct
   * address arrives with `Sec-Fetch-Site: none`, and the response is an
   * `attachment` under CSP `sandbox`.
   */
  mode?: "write" | "read"
}

export async function guardRequest(
  request: Request,
  { envelope, mode = "write" }: GuardOptions = {}
): Promise<GuardResult> {
  const origin = requestOriginOf(request, appOrigin())
  if (mode === "read") {
    // Без правила походження сесію не продовжуємо: міжсайтова навігація не
    // має спричиняти запису в базу й `Set-Cookie`
    return admitted(
      request,
      origin,
      await verifySession(request.headers, { disableRefresh: true })
    )
  }
  // Походження — до `getSession`, яка може продовжити сесію записом у базу й
  // `Set-Cookie`, тож міжсайтовий запит не має до неї дійти.
  if (checkRequestOrigin(origin, envelope) !== undefined) {
    return refused(request, "origin")
  }
  return admitted(request, origin, await verifySession(request.headers))
}

function admitted(
  request: Request,
  origin: RequestOrigin,
  claims: Claims | null
): GuardResult {
  if (claims === null || claims.is_anonymous !== false) {
    return refused(request, "unauthenticated")
  }
  return { ok: true, claims, origin }
}
