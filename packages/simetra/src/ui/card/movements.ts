import { ChevronDown, ChevronRight } from "lucide-react"
import {
  createElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react"
import { useResult } from "simetra/data/react"
import type { CatalogEntryRegister } from "simetra/model"
import type { FormState } from "simetra/ui/model"
import { useCatalogIndex, useTimeZone } from "../catalog"
import { isNumeric } from "../fields"
import { ROW_HEIGHT, TABLE_HEAD_HEIGHT } from "../list/geometry"
import { useTextOptions, useTexts } from "../messages"
import { Button } from "../primitives/button"
import {
  movementColumn,
  movementRows,
  registersOf,
  resultState,
  shownColumns,
  shownRefs,
} from "../result/register-rows"
import { ResultTable } from "../result/result-table"
import type { ResultColumn } from "../result/types"

/** Рядків на сторінку; рухів документа — стільки, скільки в нього рядків. */
const PAGE = 50
/** Більше рядків таблиця гортає у своїй області. */
const ROWS_MAX = 10
/** Місце під скелетон чи слова, коли рядків немає. */
const ROWS_EMPTY = 3

/** The movements of one document in one register. */
function RegisterMovements(props: {
  register: CatalogEntryRegister
  object: string
  id: string
  version: number | undefined
}): ReactElement {
  const { register, object, id, version } = props
  const catalog = useCatalogIndex()
  const options = useTextOptions()
  const timezone = useTimeZone()
  const { message, title } = useTexts()
  const columns = useMemo(() => shownColumns(register), [register])
  const include = useMemo(() => shownRefs(columns, catalog), [columns, catalog])
  const view = useResult({
    query: {
      register: { kind: register.kind, name: register.name },
      source: "movements",
      where: {
        attribute: movementColumn(register, "recorder")!.name,
        op: "eq",
        value: { type: object, id },
      },
    },
    include,
    limit: PAGE,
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
  // Рухів поменшало, і сторінка спорожніла: «рухів немає» було б неправдою.
  const beyond =
    view.status === "ready" && view.rows.length === 0 && view.hasPrevious
  useEffect(() => {
    if (beyond) view.previousPage()
  }, [beyond])
  const path = `catalog.${register.kind}.${register.name}`
  const name = title(path, register.title, register.name)
  const state = resultState(view, message)
  // Вигляд, що втратив право, рядків не показує, хоч що лишилось у знімку.
  const rows =
    view.status === "purged" || view.isStale
      ? []
      : movementRows(register, columns, view.rows, catalog, {
          ...options,
          timezone,
        })
  // Менше рядків таблиця займає сама.
  const lines = rows.length === 0 ? ROWS_EMPTY : ROWS_MAX
  return createElement(
    "div",
    { "data-movements": `${register.kind}.${register.name}` },
    createElement("h3", { className: "simetra-card__movements-title" }, name),
    createElement(ResultTable, {
      label: name,
      groupColumns: [],
      columns: columns.map((column): ResultColumn => ({
        id: column.name,
        title: title(`${path}.${column.name}`, column.title, column.name),
        align: isNumeric(column) ? "end" : "start",
      })),
      rows,
      state,
      emptyText: message("movements.empty"),
      height: TABLE_HEAD_HEIGHT + lines * ROW_HEIGHT,
      ...(view.hasNext || view.hasPrevious
        ? {
            paging: {
              hasNext: view.hasNext,
              hasPrevious: view.hasPrevious,
              atLimit: view.atOffsetLimit,
              onNext: view.nextPage,
              onPrevious: view.previousPage,
            },
          }
        : {}),
    })
  )
}

/**
 * What a posted document wrote to the registers, read only after the person
 * asks. A document that is not posted has no movements, so nothing is read and
 * nothing is shown; opened, the section opens again after the next posting.
 */
export function Movements(props: {
  object: string
  id: string
  draft: FormState
}): ReactElement | null {
  const { object, id, draft } = props
  const catalog = useCatalogIndex()
  const { message } = useTexts()
  const [open, setOpen] = useState(false)
  const contentId = useId()
  const registers = useMemo(
    () => registersOf(object, catalog),
    [object, catalog]
  )
  const { shown } = draft
  if (draft.posted !== true || shown === undefined || registers.length === 0)
    return null
  return createElement(
    "div",
    { className: "simetra-card__section", "data-region": "movements" },
    createElement(
      "h2",
      { className: "simetra-card__section-title" },
      createElement(
        Button,
        {
          variant: "ghost",
          "aria-expanded": open,
          "aria-controls": open ? contentId : undefined,
          onClick: () => setOpen(!open),
        },
        createElement(open ? ChevronDown : ChevronRight, {
          size: "1em",
          "aria-hidden": true,
        }),
        message("movements.title")
      )
    ),
    !open
      ? null
      : createElement(
          "div",
          { id: contentId, className: "simetra-card__movements" },
          !draft.unsent
            ? null
            : createElement(
                "p",
                {
                  "data-hint": "movements-of-saved",
                  className: "simetra-card__section-note",
                },
                message("movements.ofSaved")
              ),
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
