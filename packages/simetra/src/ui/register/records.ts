import {
  createElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import { Plus } from "lucide-react"
import { useCan, type UseResultResult } from "simetra/data/react"
import { zonedDayStart, type CatalogEntryRegister } from "simetra/model"
import { useTimeZone } from "../catalog"
import { OfferButtons, useOfferReason } from "../list/create-button"
import type { ListAddress } from "../list/list-address"
import { useTexts } from "../messages"
import { useNewRecordScopes } from "../selected-scope"
import {
  isRecordOf,
  keyValueOf,
  recordKeyOfValues,
  type RegisterKeyValue,
  type RegisterRecord,
  type RegisterRecordPlace,
} from "./open-record"
import { RecordWindow, type RecordWindowProps } from "./record-window"
import { standardColumn } from "./register-columns"
import { shownRows, type RegisterTableProps } from "./register-table"

type Row = UseResultResult["rows"][number]
type Values = Readonly<Record<string, unknown>>

/**
 * The dimensions a new record starts with: those the filter narrows to one
 * value.
 */
function filteredDimensions(
  register: CatalogEntryRegister,
  { filter }: Pick<ListAddress, "filter">
): Record<string, RegisterKeyValue> {
  const initial: Record<string, RegisterKeyValue> = {}
  for (const { name, role } of register.fields) {
    const condition = role === "dimension" ? filter.get(name) : undefined
    if (condition === undefined) continue
    // Форма умови для посилання дає лише перелік.
    const only =
      "eq" in condition
        ? condition.eq
        : "in" in condition && condition.in.length === 1
          ? condition.in[0]
          : undefined
    const value = keyValueOf(only)
    if (value !== undefined) initial[name] = value
  }
  return initial
}

/**
 * «Add» of a register, by the rule of «Create» of a list: `null` without the
 * right to write, disabled with the reason while the scope is not chosen.
 */
export function AddRecordButton(props: {
  /** Logical name of the register. */
  register: string
  entry: CatalogEntryRegister
  onAdd(this: void): void
}): ReactElement | null {
  const { register, entry, onAdd } = props
  const { scope, missing } = useNewRecordScopes()(entry)
  const right = useCan("write", register, { scope: scope ?? null })
  const reasonOf = useOfferReason()
  if (right === "denied") return null
  return createElement(OfferButtons, {
    offers: [
      { action: "add", icon: Plus, label: "action.add", onPress: onAdd },
    ],
    reason: reasonOf(missing, right),
  })
}

/**
 * What became of a written record in the rows, and where the focus goes when its
 * window closes: to the row of the record, else to «Add».
 */
export function useRecordRow(input: {
  register: CatalogEntryRegister
  view: UseResultResult
  /** The host: the table and «Add» stand in it. */
  root: RefObject<HTMLElement | null>
  /** The record open in the window. */
  opened: RegisterRecord | undefined
}) {
  const { register, view, root, opened } = input
  const { message } = useTexts()
  const [written, setWritten] = useState<Values>()
  /** The record the window was about last. */
  const last = useRef<Values | undefined>(undefined)
  /** Фокус віддано «Додати», бо рядок записаного ще читається. */
  const waits = useRef(false)
  const rows = shownRows(view)
  const isConfirmed = view.status === "ready" && !view.isUnconfirmed

  // Вікно питає місце фокуса вже після свого останнього кадру.
  const latest = useRef(rows)
  useLayoutEffect(() => {
    latest.current = rows
  })

  const rowOf = (key: Values, among = rows): Row | undefined =>
    among.find(({ values }) => isRecordOf(register, key, values))
  const elementOf = (key: Values): HTMLElement | null => {
    const row = rowOf(key, latest.current)
    const slot = [
      ...(root.current?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []),
    ].find((one) => one.dataset.rowKey === row?.key)
    return slot?.querySelector<HTMLElement>('[role="row"]') ?? null
  }
  const addButton = () =>
    root.current?.querySelector<HTMLElement>('[data-action="add"]') ?? null
  const placeOfFocus = (): HTMLElement | null => {
    const own = last.current && elementOf(last.current)
    if (own != null) {
      bringIntoView(own)
      return own
    }
    waits.current = last.current !== undefined
    return (
      addButton() ??
      root.current?.querySelector<HTMLElement>('[role="grid"]') ??
      null
    )
  }
  const settleFocus = () => {
    // Вікно віддає фокус не в ту саму мить, що зникає: доти чекаємо.
    if (
      !waits.current ||
      !isConfirmed ||
      document.activeElement !== addButton()
    )
      return
    waits.current = false
    const own = last.current && elementOf(last.current)
    if (own == null) return
    own.focus({ preventScroll: true })
    bringIntoView(own)
  }
  useEffect(settleFocus)
  // З відкритого, а не з натиснутого: людина могла лишитись у своїй формі, а
  // інший запис — стати на місце щойно записаного.
  const openedText = opened && JSON.stringify(opened)
  useLayoutEffect(() => {
    if (openedText === undefined) return
    const now = JSON.parse(openedText) as RegisterRecord
    last.current = "key" in now ? now.key : undefined
    waits.current = false
    setWritten(undefined)
  }, [openedText])
  return {
    /** The record of the window is deleted: its row is no place any more. */
    deleted() {
      last.current = undefined
    },
    written(key: Values) {
      last.current = key
      setWritten(key)
    },
    placeOfFocus,
    onFocus({ target }: FocusEvent) {
      if (target === addButton()) settleFocus()
      // Людина пішла далі сама: її місця вже не чіпаємо. На сітку фокус ставить
      // сам екран, коли вікно зникає з ним.
      else if (target.role !== "grid") waits.current = false
    },
    // Відбір чи дата новий запис ховає: без цих слів людина ввела б його вдруге.
    // Доки рядки перечитуються, «немає» було б неправдою.
    note:
      written === undefined || !isConfirmed
        ? null
        : createElement(
            "span",
            { "data-hint": "created" },
            message(
              rowOf(written) === undefined
                ? "list.createdNotShown"
                : "list.created"
            )
          ),
  }
}

/** What the window of a record tells the rows under it. */
export interface RecordRows extends Pick<
  RecordWindowProps,
  "onWritten" | "onDeleted"
> {
  finalFocus(this: void): HTMLElement | null
}

/**
 * Вікно дає фокус без прокрутки, а список тримає на місці той рядок, що був
 * першим: новий над ним лишився б поза екраном.
 */
const bringIntoView = (row: HTMLElement) =>
  requestAnimationFrame(() => row.scrollIntoView({ block: "nearest" }))

/** What the screen of a register draws of its records. */
export interface RegisterRecords {
  readonly add: ReactNode
  readonly note: ReactNode
  readonly window: ReactNode
  readonly table: Pick<RegisterTableProps, "onOpenRecord" | "isOpened">
  onFocus(this: void, event: FocusEvent): void
}

const NO_RECORDS: RegisterRecords = {
  ...{ add: null, note: null, window: null },
  table: {},
  onFocus: () => {},
}

/**
 * Adding, opening and changing the records of an independent information
 * register over its rows. Without `place`, and in a register the documents
 * write, there is nothing of it.
 */
export function useRegisterRecords(input: {
  /** Logical name of the register. */
  name: string
  register: CatalogEntryRegister
  place: RegisterRecordPlace | undefined
  view: UseResultResult
  address: ListAddress
  /** The date the rows are in force on, and the day the project has now. */
  date: string | undefined
  today: string
  root: RefObject<HTMLElement | null>
  /**
   * The window stands apart from the rows, and its owner draws it: here it finds
   * what it tells the rows. Without it the window is drawn beside them.
   */
  apart?: RefObject<RecordRows | null> | undefined
}): RegisterRecords {
  const { name, register, place, view, address, date, today, root } = input
  const { apart } = input
  const timezone = useTimeZone()
  const row = useRecordRow({ register, view, root, opened: place?.opened })
  const rows: RecordRows = {
    onWritten: row.written,
    onDeleted: row.deleted,
    finalFocus: row.placeOfFocus,
  }
  // Вікно над карткою переживає рядки під ним, тож питає завжди чинні.
  useLayoutEffect(() => {
    if (apart === undefined) return
    apart.current = rows
    return () => {
      if (apart.current === rows) apart.current = null
    }
  })
  if (place === undefined || register.records === undefined) return NO_RECORDS
  const { opened, onOpen, onClose } = place
  const onAdd = () => {
    const period = standardColumn(register, "period")?.name
    // «Сьогодні» — поточна мить: її поставить саме вікно.
    const start =
      date === undefined || date === today
        ? undefined
        : zonedDayStart(date, timezone)
    onOpen({
      initial: {
        ...filteredDimensions(register, address),
        ...(period === undefined || start === undefined
          ? {}
          : { [period]: start }),
      },
    })
  }
  const openedKey =
    opened !== undefined && "key" in opened ? opened.key : undefined
  return {
    onFocus: row.onFocus,
    add: createElement(AddRecordButton, {
      register: name,
      entry: register,
      onAdd,
    }),
    note: row.note,
    window:
      opened === undefined || apart !== undefined
        ? null
        : createElement(RecordWindow, {
            ...{ register: name, record: opened, onOpen, onClose },
            ...rows,
          }),
    table: {
      onOpenRecord: ({ values }) => {
        const key = recordKeyOfValues(register, values)
        return key && (() => onOpen({ key }))
      },
      isOpened: ({ values }) =>
        openedKey !== undefined && isRecordOf(register, openedKey, values),
    },
  }
}
