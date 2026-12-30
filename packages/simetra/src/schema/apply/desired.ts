import {
  loadSqlParser,
  withColumnReads,
  type CompiledModel,
  type SqlParser,
} from "simetra/compiler"
import { PLATFORM_SCHEMA } from "simetra/model"
import { engineScope, type EngineDiagnostic, type EngineScope } from "../engine"
import { renderDesiredState } from "../render"
import type { DeferredColumns } from "./deferred"
import { renderApplyState } from "./state"

/** Бажаний стан застосування: SQL, межа й діагностики межі. */
export interface ApplyDesired {
  sql: string
  scope: EngineScope
  diagnostics: EngineDiagnostic[]
}

/**
 * Бажаний стан, який бачать і звірка, і застосування (спека користувачів §3):
 * рендер моделі плюс стан застосування, а схема `simetra` — у межі завжди.
 * Одна функція на обох, щоб `diff` і `apply` не розійшлися в тому, що
 * вважають бажаним.
 *
 * `deferred` — відкладені колонки цілі (`deferredColumns`, спека промоції §5).
 * Параметр обов'язковий: викликач, що забув про них, дістав би план, який
 * прибирає колонки й відкриває їх на читання.
 */
export async function desiredForApply(
  model: CompiledModel,
  deferred: DeferredColumns
): Promise<ApplyDesired> {
  const { scope, diagnostics } = await engineScope(model)
  return {
    sql: `${renderDesiredState(withDeferred(model, deferred, await loadSqlParser())).sql}\n\n${renderApplyState(model)}`,
    scope: {
      ...scope,
      schemas: [...new Set([...scope.schemas, PLATFORM_SCHEMA])].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0
      ),
    },
    diagnostics,
  }
}

/**
 * Модель для рендера з відкладеними колонками: вони стоять у `CREATE TABLE`, бо
 * дослівне подання чи функція може їх читати, а гранти читання їхніх таблиць
 * стають переліком колонок моделі.
 */
function withDeferred(
  model: CompiledModel,
  { columns, enumTypes }: DeferredColumns,
  parse: SqlParser
): Parameters<typeof renderDesiredState>[0] {
  if (columns.length === 0) return model
  const heldBy = (t: { schema: string; name: string }) =>
    columns.filter((d) => d.schema === t.schema && d.table === t.name)
  const holders = model.physical.tables.filter((t) => heldBy(t).length > 0)
  return {
    physical: {
      tables: model.physical.tables.map((t) => ({
        ...t,
        columns: [
          ...t.columns,
          ...heldBy(t).map((d) => ({ ...d.column, origin: {} })),
        ],
      })),
      enumTypes: [...model.physical.enumTypes, ...enumTypes],
    },
    sqlUnits: withColumnReads(
      model.sqlUnits,
      model.contracts.access,
      holders.map((t) => ({
        table: { schema: t.schema, name: t.name },
        columns: t.columns.map((c) => c.name),
      })),
      parse
    ),
    creationOrder: [
      ...enumTypes.map(({ schema, name }) => ({
        type: "enumType" as const,
        schema,
        name,
      })),
      ...model.creationOrder,
    ],
  }
}
