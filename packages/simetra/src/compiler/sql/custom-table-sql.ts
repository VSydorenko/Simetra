import type { CustomTable } from "simetra/model"

type FkAction = CustomTable["foreignKeys"][number]["onDelete"]

/*
 * SQL, прикріплений до прийнятої таблиці в метаданих: спільне для суддів
 * стадії 4 (`checkDeclaredExpressions`, цілісність FK) і замикання обходу
 * голів (`Walk.relation`, #725), тож одне правило — одне місце.
 */

/** Дії FK, що змінюють дочірні рядки разом з батьківським. */
export const CASCADING_FK_ACTIONS: ReadonlySet<FkAction> = new Set([
  "cascade",
  "setNull",
  "setDefault",
])
