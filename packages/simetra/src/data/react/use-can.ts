import { useCallback, useMemo, useSyncExternalStore } from "react"
import type { CanAnswer, CanOptions, PlannedRead } from "../store/rights"
import { runtimeHandleOf } from "../runtime/handle"
import { useDataRuntime } from "./provider"

// Відповідь без живого рантайму — літерал, а не `answerOf(undefined)`:
// значення з `store/rights` у входах `simetra/data` і `simetra/data/react`
// зробили б модуль прав спільним чанком двох входів (тест пакування
// «each tier is self-contained in dist»).
const NO_RUNTIME: CanAnswer = "server-decides"

/** One question of {@link useCanEach}: the object, register or report and its scope. */
export interface CanTarget {
  /** The object, the register or the report, `"<Kind>.<Name>"`. */
  readonly object: string
  /** The scope of a scoped object or register; an unscoped one and a report ignore it. */
  readonly scope?: string | null
  /** The action to ask about this object instead of the common one. */
  readonly action?: string
}

type Ask = (action: string, object: string, options: CanOptions) => CanAnswer

/**
 * Спільне тіло `useCan` і `useCanEach`: одна підписка на рантайм тримача і
 * суд ядра. `judge` повертає рядок: відповідь — примітив, тож рівність
 * `useSyncExternalStore` пропускає рендер без зміни, а масив чи об'єкт
 * рендерили б без кінця.
 */
function useRightsAnswer<T extends string>(judge: (ask: Ask) => T): T {
  const runtime = useDataRuntime()
  // Підписка залежить лише від рантайму: нова на кожен рендер щоразу
  // знімала б і ставила утримувача знімка.
  const subscribe = useCallback(
    (listener: () => void) =>
      runtime === undefined ? () => {} : runtime.onRightsChange(listener),
    [runtime]
  )
  const judged = (planned: PlannedRead) => () =>
    judge((action, object, options) =>
      runtime === undefined
        ? NO_RUNTIME
        : runtimeHandleOf(runtime).can(action, object, options, planned)
    )
  return useSyncExternalStore(
    subscribe,
    // Хук — підписник, що підключається: перший кадр до підписки відповідає
    // так, як після неї, без кадру `server-decides`.
    judged("subscription"),
    // Знімок сервера React бере саме на сервері й у кадрі гідратації: читання
    // прав там заплановане гідратацією (клієнт просить `rights` після
    // `endHydration`), тож «вирішить знімок» чекає на обох боках однаково,
    // навіть коли власне читання прав сервера не вдалося.
    judged("hydration")
  )
}

/**
 * The rights answer for `action` on `object` (`"<Kind>.<Name>"`), as
 * `DataRuntime.can` gives it: `"allowed"` — active;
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
 *
 * A register is asked about `"read"` and `"write"`. `"denied"` — no grant row of
 * that action can open a record of it (in the `scope` of the question, when the
 * register is scoped and a scope is given); `publicRead` counts for `"read"`
 * only, and a register the client cannot write (`writeRecords` refuses it) is
 * always `"denied"` for `"write"`. `"awaiting-snapshot"` — as above. Otherwise
 * `"server-decides"`, never `"allowed"`: a grant for another dimension value
 * looks the same, and the database refuses it. `"write"` is the right of the
 * modes `merge` and `replace`; a grant of `"append"` alone is `"denied"` here,
 * and any other action, `"append"` too, is always `"server-decides"`.
 */
export function useCan(
  action: string,
  object: string,
  options: CanOptions = {}
): CanAnswer {
  return useRightsAnswer((ask) => ask(action, object, options))
}

const SEPARATOR = ","

/**
 * The answers of {@link useCan} for `action` on every target, in the order of
 * `targets`: for a menu or another list whose length changes between renders.
 * A target with an `action` of its own is asked about that one.
 * One subscription serves the whole list, and a new `targets` array on every
 * render is fine: the component re-renders only when an answer changes, and
 * the returned array stays the same until then. An empty list gives `[]`.
 */
export function useCanEach(
  action: string,
  targets: readonly CanTarget[]
): readonly CanAnswer[] {
  const joined = useRightsAnswer((ask) =>
    targets
      .map(({ object, scope, action: own = action }) =>
        ask(own, object, scope === undefined ? {} : { scope })
      )
      .join(SEPARATOR)
  )
  return useMemo(
    () => (joined === "" ? [] : (joined.split(SEPARATOR) as CanAnswer[])),
    [joined]
  )
}
