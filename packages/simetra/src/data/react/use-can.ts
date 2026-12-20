import { useCallback, useSyncExternalStore } from "react"
import type { CanAnswer, CanOptions } from "../store/rights"
import { runtimeHandleOf } from "../runtime/handle"
import { useHolder } from "./provider"

// Відповідь без живого рантайму — літерал, а не `answerOf(undefined)`:
// значення з `store/rights` у входах `simetra/data` і `simetra/data/react`
// зробили б модуль прав спільним чанком двох входів (тест пакування
// «each tier is self-contained in dist»).
const NO_RUNTIME: CanAnswer = "server-decides"

/**
 * The rights answer for `action` on `object` (`"<Kind>.<Name>"`), as
 * `DataRuntime.can` gives it (host states spec §5.5): `"allowed"` — active;
 * `"denied"` — hidden; `"awaiting-snapshot"` — disabled while a rights read
 * decides it; `"server-decides"` — active, the database is the barrier.
 * Re-renders only when the answer changes. While mounted, the runtime keeps
 * the rights snapshot fresh and reads it when there is none, so a mounted
 * hook moves from `"awaiting-snapshot"` to the snapshot's answer, or to
 * `"server-decides"` when the read fails past its retry budget, and back to
 * `"awaiting-snapshot"` on the next read. The first frame already answers
 * as after the subscription: `"awaiting-snapshot"` where only a snapshot
 * decides and the subscription will read it, `"server-decides"` when the
 * retry budget is already spent. The server render and the hydration frame
 * answer `"awaiting-snapshot"` where only a snapshot decides: the client
 * reads the rights after `endHydration`. `"server-decides"` without a live
 * runtime.
 */
export function useCan(
  action: string,
  object: string,
  options: CanOptions = {}
): CanAnswer {
  const holder = useHolder()
  const runtime = useSyncExternalStore(
    holder.subscribe,
    holder.current,
    holder.current
  )
  // Підписка залежить лише від рантайму: нова на кожен рендер щоразу
  // знімала б і ставила утримувача знімка.
  const subscribe = useCallback(
    (listener: () => void) =>
      runtime === undefined ? () => {} : runtime.onRightsChange(listener),
    [runtime]
  )
  // Відповідь — примітив, тож рівність `useSyncExternalStore` пропускає
  // рендер без зміни; кешу поза знімком ядра немає. Сервер читає той самий
  // знімок рантайму, що й клієнт.
  // Хук — підписник, що підключається: перший кадр до підписки відповідає
  // так, як після неї (спека станів хоста §5.5), без кадру `server-decides`.
  const answer = (): CanAnswer =>
    runtime === undefined
      ? NO_RUNTIME
      : runtimeHandleOf(runtime).can(action, object, options, "subscription")
  // Знімок сервера React бере саме на сервері й у кадрі гідратації: читання
  // прав там заплановане гідратацією (клієнт просить `rights` після
  // `endHydration`), тож «вирішить знімок» чекає на обох боках однаково,
  // навіть коли власне читання прав сервера не вдалося (спека станів хоста
  // §5.5 «SSR»).
  const serverAnswer = (): CanAnswer =>
    runtime === undefined
      ? NO_RUNTIME
      : runtimeHandleOf(runtime).can(action, object, options, "hydration")
  return useSyncExternalStore(subscribe, answer, serverAnswer)
}
