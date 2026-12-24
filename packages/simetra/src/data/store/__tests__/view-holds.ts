import { coreInternals, type CoreSession } from "../core"
import type { ReadEvent } from "../source"
import type { SubsetRegistry } from "../subsets"
import type { Key, ObjectName, ViewHandle, ViewSpec } from "../types"
import type { O2Input } from "./o2"
import type { HeldRows } from "./oracles"

/**
 * Рядки, які вигляд цілі тримає на мить старту читання: обов'язок читання рядка
 * закриває читання вигляду, що саме його тримає. Свої рядки — з публічного
 * знімка; цілі `include` — з реєстру, бо видалена ціль у знімку порожня. Реєстр
 * тут лише називає ціль, а чи її прочитано, О2 судить за запитом.
 */
export const viewHolds =
  (
    registry: Pick<SubsetRegistry, "find">,
    specs: readonly ViewSpec[],
    handleOf: (v: number) => ViewHandle
  ) =>
  (event: ReadEvent): HeldRows => {
    const own: string[] = []
    const included: string[] = []
    if (event.target.kind !== "view") return { own, included }
    for (const [v, spec] of specs.entries()) {
      const sub = registry.find(spec)
      if (sub?.targetId !== event.target.id) continue
      for (const row of handleOf(v).getSnapshot().rows)
        own.push(`${spec.object}\u0000${row.key}`)
      // ТЧ — тримачка шапки власника (рядок 22): її читання читає й шапку.
      if (spec.kind === "section") own.push(`${spec.object}\u0000${spec.owner}`)
      for (const [object, keys] of sub.included)
        for (const key of keys) included.push(`${object}\u0000${key}`)
    }
    return { own, included }
  }

/** Що сховище тримає за ключем (`O2Input.storedVersion`). */
export const storedVersionOf =
  (core: CoreSession): O2Input["storedVersion"] =>
  (object, key) => {
    const e = coreInternals(core)
      .objects.get(object as ObjectName)
      ?.rows.get(key as Key)
    return e?.removed === undefined ? e?.row?.version : "removed"
  }
