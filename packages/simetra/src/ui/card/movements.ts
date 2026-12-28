import {
  createElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  type ReactElement,
} from "react"
import { useCanEach, useResult } from "simetra/data/react"
import type { CatalogEntryRegister } from "simetra/model"
import type { FormState } from "simetra/ui/model"
import { useCatalogEntry, useCatalogIndex } from "../catalog"
import { RefView, refInclude } from "../fields"
import type { RowScope } from "../fields/ref-search"
import { useTableFocus } from "../list/list-table"
import { useTexts } from "../messages"
import { EmptyState } from "../primitives/empty-state"
import {
  registerColumns,
  registersOf,
  standardColumn,
} from "../register/register-columns"
import { RegisterStatus, RegisterTable } from "../register/register-table"
import { postingColumns } from "./posting"

/** The movements of one document in one register. */
function RegisterMovements(props: {
  register: CatalogEntryRegister
  object: string
  id: string
  version: number | undefined
}): ReactElement {
  const { register, object, id, version } = props
  const catalog = useCatalogIndex()
  const { message, title } = useTexts()
  const titleId = useId()
  const grid = useRef<HTMLDivElement | null>(null)
  const onFocus = useTableFocus(grid)
  // Документ у кожному рядку той самий.
  const recorder = standardColumn(register, "recorder")!.name
  const columns = useMemo(
    () => registerColumns(register, message).filter((c) => c.name !== recorder),
    [register, message, recorder]
  )
  const include = useMemo(
    () => refInclude(columns, catalog),
    [columns, catalog]
  )
  const view = useResult({
    query: {
      register: { kind: register.kind, name: register.name },
      source: "movements",
      where: {
        attribute: recorder,
        op: "eq",
        value: { type: object, id },
      },
    },
    include,
  })
  // Утриманий вигляд віддав би рухи попереднього проведення. Перше читання вже
  // в дорозі — друге поруч із ним зайве.
  const opened = useRef(false)
  useEffect(() => {
    if (view.status !== "loading") view.refresh()
    return () => {
      opened.current = false
    }
  }, [])
  // Власна команда вигляду регістра не зачіпає, а сигналів застосунок може не
  // мати: перечитує нова версія документа.
  useEffect(() => {
    if (opened.current) view.refresh()
    opened.current = true
    // `refresh` новий на кожен знімок: залежність від нього читала б без кінця.
  }, [version])
  const path = `catalog.${register.kind}.${register.name}`
  const name = title(path, register.title, register.name)
  return createElement(
    "div",
    {
      "data-movements": `${register.kind}.${register.name}`,
      className: "simetra-list simetra-list--part",
      onFocus,
    },
    createElement(
      "div",
      { className: "simetra-list__top" },
      createElement(
        "h2",
        { id: titleId, className: "simetra-list__title" },
        name
      ),
      createElement(
        "div",
        { "data-region": "panel", className: "simetra-list__panel" },
        createElement(RegisterStatus, { view, hasFilter: false })
      )
    ),
    createElement(RegisterTable, {
      register,
      view,
      columns,
      grid,
      labelledBy: titleId,
      titleOf: ({ name, attribute }) =>
        title(`${path}.${name}`, attribute.title, name),
      order: [],
      size: "content",
      contentKey: `${object}:${id}`,
      empty: createElement(EmptyState, { title: message("movements.empty") }),
    })
  )
}

/** The registers a saved document writes to; none — it has no movements tab. */
export function useMovementRegisters(
  object: string
): readonly CatalogEntryRegister[] {
  const catalog = useCatalogIndex()
  return useMemo(() => registersOf(object, catalog), [object, catalog])
}

/**
 * What a posted document wrote to the registers: read once the tab is open. A
 * document that is not posted has no movements, so nothing is read; the tab
 * says it, and shows the new ones after the next posting. A register the user
 * may not read has no section; when none is left, the tab says that.
 */
export function Movements(props: {
  registers: readonly CatalogEntryRegister[]
  object: string
  id: string
  draft: FormState
  /** The scope of the document: its movements are in the same one. */
  rowScope: RowScope | null | undefined
}): ReactElement | null {
  const { object, id, draft, rowScope } = props
  const { message } = useTexts()
  // Питаємо в скоупі документа, а не вибраному: рухи лежать у ньому.
  const answers = useCanEach(
    "read",
    props.registers.map(({ kind, name }) => ({
      object: `${kind}.${name}`,
      scope: rowScope?.value,
    }))
  )
  const registers = props.registers.filter((_, n) => answers[n] !== "denied")
  const { at } = postingColumns(useCatalogEntry(object))
  const { shown } = draft
  // Непрочитане чи приховане «не проведено» не кажемо: цього ще ніхто не знає.
  if (shown === undefined || draft.posted === undefined) return null
  const moment = at && shown.values[at.name]
  const note = (hint: string, text: string) =>
    createElement(
      "p",
      { "data-hint": hint, className: "simetra-card__section-note" },
      text
    )
  return createElement(
    "div",
    { className: "simetra-card__section", "data-region": "movements" },
    !draft.posted
      ? note("movements-not-posted", message("movements.notPosted"))
      : createElement(
          "div",
          { className: "simetra-card__movements" },
          moment === undefined || moment === null || at === undefined
            ? null
            : createElement(
                "p",
                {
                  "data-hint": "posted-at",
                  className: "simetra-card__section-note",
                },
                message("posting.posted"),
                " ",
                createElement(RefView, { attribute: at, value: moment })
              ),
          !draft.unsent
            ? null
            : note("movements-of-saved", message("movements.ofSaved")),
          registers.length === 0
            ? note("movements-denied", message("movements.denied"))
            : null,
          registers.map((register) =>
            createElement(RegisterMovements, {
              key: register.id,
              register,
              object,
              id,
              version: shown.version,
            })
          )
        )
  )
}
