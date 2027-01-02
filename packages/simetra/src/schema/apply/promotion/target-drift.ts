import type { EngineDiagnostic } from "../../engine"
import { applyDiagnostic } from "../diagnostic"
import { type DriftSubject, unverified, differenceReader } from "../group-plan"

/**
 * Промоція застосовується лише до цілі, рівної застосованому стану (спека
 * промоції §8, ADR-0193). Хто пише прийняту таблицю, вирішує `promote` над
 * файлами, а `record.base` прив'язує той вердикт до стану marker, тож ціль поза
 * цим станом могла дістати письменника, якого ніхто не судив. Дозвіл `drift`
 * промоції не відкриває. `undefined` — ціль доведено рівною.
 *
 * Гранти й типові привілеї названо першими й з ролями: саме їх відкличе
 * застосування попереднього стану, до якого відсилає підказка.
 */
export function promotionDriftRefusal(
  p: DriftSubject & { file: string }
): EngineDiagnostic | undefined {
  const { verdict, file } = p
  if (verdict.proven) return undefined
  if (unverified(verdict))
    return applyDiagnostic("plan.promotion-drift", "error", {
      file,
      cause: "unverified",
    })
  const { own, named } = differenceReader(p)
  return applyDiagnostic("plan.promotion-drift", "error", {
    file,
    cause: "drift",
    ...named(verdict.differences),
    // Секція відбитка без різниці моделі об'єкта не називає: і про належність
    // до одиниці тоді нічого не відомо
    elsewhere:
      verdict.differences.length > 0 && !verdict.differences.some(own)
        ? "yes"
        : "no",
  })
}
