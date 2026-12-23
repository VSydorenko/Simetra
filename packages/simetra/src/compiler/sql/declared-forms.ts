import type { CustomTable, Project } from "simetra/model"
import { diagnostic, type Diagnostic } from "../diagnostics"
import type { ParsedObject } from "../stages/files"
import { isDeclaredTable } from "../stages/model"
import { declaredExpressions } from "./custom-table-sql"
import {
  isColumnDefault,
  isSingleExpression,
  isSingleType,
} from "./expression-form"
import type { SqlParser } from "./parse"

/**
 * `customTable.sql-form`: кожен текст прийнятої таблиці, який рендер вставляє в
 * DDL дослівно, — рівно один вираз, а `pgType` — рівно одна назва типу
 * (`docs/architecture/application-sql.md` «Вирази й типи прийнятої таблиці»).
 * Решта суддів читає вирази як дерево одного виразу, тож текст іншої форми
 * дійшов би до бази несудженим.
 */
export function checkDeclaredForms(
  objects: readonly ParsedObject[],
  project: Project,
  parse: SqlParser
): Diagnostic[] {
  return objects.filter(isDeclaredTable).flatMap((object) => {
    const table = object.data as CustomTable
    const refused = (pointer: string, expected: "expression" | "type") =>
      diagnostic("customTable.sql-form", object.file, pointer, {
        schema: table.schema ?? project.defaultSchema,
        name: table.physicalName ?? table.name,
        expected,
      })
    const expressions = declaredExpressions(table)
      .filter(
        ({ text, column }) =>
          !isSingleExpression(text, parse) ||
          (column === true && !isColumnDefault(text, parse))
      )
      .map(({ pointer }) => refused(pointer, "expression"))
    const types = table.columns.flatMap(({ pgType }, i) =>
      pgType === undefined || isSingleType(pgType, parse)
        ? []
        : [refused(`/columns/${i}/pgType`, "type")]
    )
    return [...expressions, ...types]
  })
}
