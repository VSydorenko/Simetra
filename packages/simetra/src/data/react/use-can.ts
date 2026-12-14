import { useCallback, useSyncExternalStore } from "react"
import type { CanAnswer, CanOptions } from "../store/rights"
import { useHolder } from "./provider"

/**
 * The coarse rights answer for `action` on `object` (`"<Kind>.<Name>"`), as
 * `DataRuntime.can` gives it (`docs/architecture/client-data.md` «Кеш прав
 * клієнта» «Обчислювач»): `true`, `false` or `"unknown"` — show an `"unknown"`
 * action as available, the database is the barrier. Re-renders only when the
 * answer changes. While mounted, the runtime keeps the rights snapshot fresh
 * and reads it when there is none. `"unknown"` without a live runtime.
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
  const answer = (): CanAnswer =>
    runtime === undefined ? "unknown" : runtime.can(action, object, options)
  return useSyncExternalStore(subscribe, answer, answer)
}
