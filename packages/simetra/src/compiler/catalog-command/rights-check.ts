import type { ObjectTable } from "simetra/model"
import type { TableRightsContract } from "../contracts"
import {
  judgedByRow,
  renderCondition,
  rightsPredicates,
  type PredicateDml,
} from "../rights/predicates"

/**
 * Кваліфікатор рядка: змінна ядра (`v_old` — стан під замком рядка, `v_new` —
 * стан «після» запису) чи псевдонім рядка в `EXISTS` функції запобіжника
 * (`simetra.rights_require`): та сама формула, що в ядра, над іншим рядком.
 */
export type RowQualifier = string

/**
 * Предикати права дії над змінною рядка ядра (спека П4 §6.7): той самий будівник
 * `rightsPredicates`, що й політики запису, лише з кваліфікатором рядка, тож
 * перевірка ядра й RLS не можуть розійтися другою реалізацією формули. Дія —
 * літерал функції ядра, а не `command_action()`: контекст звірено раніше
 * (спека П4 §6.6), а літерал не залежить від того, що поставив T3. `dml` —
 * DML функції ядра, як у політики: створення кореня скоупу судить та сама
 * булева форма, що й політика `INSERT` кореня (`docs/architecture/rights.md`
 * «Політики запису й ядро команди»). Один рядок — AND умов одного предиката.
 * `rowless` — перевірка без рядка (об'єкт без носіїв): неявне читання
 * контейнера судить сам рядок (спека прав контейнера §1), тож його предиката
 * там немає — те саме правило `judgedByRow`, що й у праві без рядка
 * (`rowFreeGrants`).
 */
export function rightsCheckPredicates(
  contract: TableRightsContract,
  action: string,
  main: ObjectTable,
  row: RowQualifier,
  dml: PredicateDml,
  rowless = false
): string[] {
  return rightsPredicates(contract, action, main, main, dml)
    .filter((predicate) => !(rowless && judgedByRow(predicate)))
    .map((predicate) =>
      predicate.conditions.map((c) => renderCondition(c, row)).join(" AND ")
    )
}

/**
 * Перевірка права ядра — OR предикатів, як OR `PERMISSIVE`-політик. Без
 * предикатів — `false`: порожній OR не має бути дозволом (fail-closed). Ядро
 * вживає її лише як `IF (…) IS NOT TRUE`, бо носій `NULL` дає `NULL`, і
 * `IF NOT (…)` пропустив би запис до сирого `42501` RLS.
 */
export function rightsCheck(
  contract: TableRightsContract,
  action: string,
  main: ObjectTable,
  row: RowQualifier,
  dml: PredicateDml,
  rowless = false
): string {
  const predicates = rightsCheckPredicates(
    contract,
    action,
    main,
    row,
    dml,
    rowless
  )
  if (predicates.length === 0) return "false"
  return predicates.map((p) => `(${p})`).join(" OR ")
}
