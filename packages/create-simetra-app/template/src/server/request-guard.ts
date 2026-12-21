// Єдиний вартовий запиту сервера шаблону
// (`docs/architecture/host-template.md` «Маршрути сигналів»,
// «Інваріанти» п. 2): `dataFn` і маршрути токенів
// сигналів проходять один і той самий порядок «походження → сесія → не анонім»,
// щоб правило не розійшлося між шляхами.
import { checkRequestOrigin, type RequestOrigin } from "simetra/server"
import { verifySession } from "./auth"
import { httpOrigin } from "./origin"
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
    // Відповідь будується при першому читанні: `dataFn` і запрошення
    // відповідають своїм конвертом і журналюють відмову самі, тож подія
    // `host.route-refusal` має з'явитися лише в маршруту, що цю відповідь віддає
    get response() {
      return (response ??= routeRefusal(request, status, reason))
    },
  }
}

/**
 * @param envelope сирий запит для правила походження (`dataFn`); маршрути
 *   токенів його не мають, а HTTP-гілка правила його не читає.
 */
export async function guardRequest(
  request: Request,
  envelope?: unknown
): Promise<GuardResult> {
  // Походження — до `getSession`, яка може продовжити сесію записом у базу й
  // `Set-Cookie`, тож міжсайтовий запит не має до неї дійти.
  const origin = httpOrigin(request)
  if (checkRequestOrigin(origin, envelope) !== undefined) {
    return refused(request, "origin")
  }
  const claims = await verifySession(request.headers)
  if (claims === null || claims.is_anonymous !== false) {
    return refused(request, "unauthenticated")
  }
  return { ok: true, claims, origin }
}
