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

/** Вираз метаданих таблиці: JSON-вказівник поля, текст і чи це `DEFAULT`. */
export interface DeclaredExpression {
  pointer: string
  text: string
  column?: true
}

/**
 * Усі SQL-вирази метаданих прийнятої таблиці
 * (`docs/architecture/application-sql.md` «Виклики функцій платформи»):
 * значення за замовчуванням, генеровані колонки, CHECK, ключі-вирази й
 * предикати індексів. Postgres обчислює їх на записі в таблицю, тож їх судить
 * дозвільний перелік виразів, а замикання досяжного агентом веде від досягнутої
 * таблиці крізь них (#725). Нове SQL-поле схеми без запису тут червонить тест
 * повноти.
 */
export function declaredExpressions(table: CustomTable): DeclaredExpression[] {
  const expressions: DeclaredExpression[] = []
  table.columns.forEach((column, i) => {
    if (column.default !== undefined) {
      expressions.push({
        pointer: `/columns/${i}/default`,
        text: column.default,
        column: true,
      })
    }
    if (column.generated !== undefined) {
      expressions.push({
        pointer: `/columns/${i}/generated/expression`,
        text: column.generated.expression,
      })
    }
  })
  table.checks.forEach((check, i) =>
    expressions.push({
      pointer: `/checks/${i}/expression`,
      text: check.expression,
    })
  )
  table.indexes.forEach((index, i) => {
    index.keys.forEach((key, k) => {
      if ("expression" in key) {
        expressions.push({
          pointer: `/indexes/${i}/keys/${k}/expression`,
          text: key.expression,
        })
      }
    })
    if (index.where !== undefined) {
      expressions.push({ pointer: `/indexes/${i}/where`, text: index.where })
    }
  })
  return expressions
}
