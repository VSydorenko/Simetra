import type { CompiledModel } from "simetra/compiler"
import {
  logicalTypeOf,
  type CatalogColumn,
  type CatalogEnumType,
} from "simetra/model"
import type { GroupMove } from "./group-move"
import { type ApplyState, markerTables } from "./state"
import { tableKey } from "./table-key"

/**
 * Відкладені колонки бажаного стану (спека промоції §5): старі колонки
 * перенесених таблиць, яких модель не має, а план без команди розробника не
 * прибирає.
 */
export interface DeferredColumns {
  columns: DeferredTableColumn[]
  /** Енами, яких модель уже не має, а відкладена колонка ще тримає. */
  enumTypes: CatalogEnumType[]
}

export interface DeferredTableColumn {
  schema: string
  /** Назва таблиці в бажаній моделі. */
  table: string
  column: CatalogColumn
  /**
   * Стара назва, коли перехід її змінює, і позначка колонки, яку не бере жоден
   * реквізит чи вираз. Обидві знає лише опис групи цього переходу.
   */
  was?: string
  unused?: true
}

/** Ціль без відкладених колонок: перше застосування чи чиста тека. */
export const NO_DEFERRED: DeferredColumns = { columns: [], enumTypes: [] }

/**
 * Перелік відкладених колонок — один вивід на план, репетицію, `diff` і
 * довідковий стан `introspect`. Окремого стану немає: колонка є в застосованому
 * каталозі marker, а в таблиці застосованого знімка моделі її немає. Таблиці
 * самого переходу marker ще описує старими, тож їхній перелік дає `group`, і
 * він повний: містить і відкладене раніше. Обидва джерела об'єднуються —
 * таблиці, перенесені раніше й поза групою, знає лише marker.
 *
 * Таблиця, якої бажана модель більше не має, відкладених не дає: її прибирає
 * звичайний план. Колонка, яку модель знову описала, — уже не відкладена.
 */
export function deferredColumns(
  state: Exclude<ApplyState, { status: "corrupt" }>,
  model: Pick<CompiledModel, "physical">,
  group: GroupMove | undefined
): DeferredColumns {
  if (state.status === "fresh") return NO_DEFERRED
  const { catalog } = state.marker
  const appliedColumns = new Map(
    catalog.tables.map((t) => [tableKey(t.schema, t.name), t.columns])
  )
  const moved = new Set(
    (group?.tables ?? []).map((t) => tableKey(t.schema, t.from))
  )
  const fromMarker = markerTables(state.marker).flatMap(
    (t): DeferredTableColumn[] => {
      const key = tableKey(t.schema, t.name)
      if (moved.has(key)) return []
      const described = new Set(t.columns.map((c) => c.name))
      return (appliedColumns.get(key) ?? [])
        .filter((c) => !described.has(c.name))
        .map((column) => ({ schema: t.schema, table: t.name, column }))
    }
  )
  const fromGroup = (group?.tables ?? []).flatMap((t) => {
    const was = appliedColumns.get(tableKey(t.schema, t.from)) ?? []
    return t.deferred.map((d): DeferredTableColumn => {
      // Коментар перехід не знімає, тож він лишається на колонці
      const comment = was.find((c) => c.name === d.from)?.comment
      return {
        schema: t.schema,
        table: t.to,
        ...(d.from === d.to ? {} : { was: d.from }),
        ...(d.use === "unused" ? { unused: true } : {}),
        column: {
          name: d.to,
          type: d.type,
          notNull: false,
          ...(d.collation === undefined ? {} : { collation: d.collation }),
          ...(comment === undefined ? {} : { comment }),
        },
      }
    })
  })
  const desired = new Map(
    model.physical.tables.map((t) => [
      tableKey(t.schema, t.name),
      new Set(t.columns.map((c) => c.name)),
    ])
  )
  const columns = [...fromMarker, ...fromGroup].filter(
    (d) =>
      desired.get(tableKey(d.schema, d.table))?.has(d.column.name) === false
  )
  return { columns, enumTypes: heldEnums(columns, catalog.enumTypes, model) }
}

function heldEnums(
  columns: readonly DeferredTableColumn[],
  applied: readonly CatalogEnumType[],
  model: Pick<CompiledModel, "physical">
): CatalogEnumType[] {
  const names = new Set(applied.map((e) => `${e.schema}.${e.name}`))
  const held = new Set(
    columns.flatMap(({ column }) => {
      const type = logicalTypeOf(column.type.replace(/(\[\])+$/, ""), names)
      return type.form === "enum" ? [tableKey(type.schema, type.name)] : []
    })
  )
  const described = new Set(
    model.physical.enumTypes.map((e) => tableKey(e.schema, e.name))
  )
  return applied.filter((e) => {
    const key = tableKey(e.schema, e.name)
    return held.has(key) && !described.has(key)
  })
}
