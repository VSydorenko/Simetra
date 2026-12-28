import {
  createElement,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import { useResult, useWriter } from "simetra/data/react"
import {
  attributeDefaults,
  type CatalogEntryRegister,
  type Filter,
} from "simetra/model"
import {
  createRecordForm,
  draftOwner,
  type CardWriteError,
  type MessageKey,
  type RecordFormController,
  type RecordFormState,
} from "simetra/ui/model"
import { useBlockedInput } from "../block-input"
import { useCatalogIndex, useTimeZone } from "../catalog"
import { HostWindow } from "../card/host-window"
import { QuestionDialog } from "../card/question-dialog"
import { RecordHeading } from "../card/record-heading"
import { useExitQuestion } from "../exit-question"
import {
  isEditableType,
  requiredFor,
  type FieldColumn,
  type RowScope,
} from "../fields"
import { useTexts } from "../messages"
import { useNavigation } from "../navigation"
import { Button } from "../primitives/button"
import type { DialogProps } from "../primitives/dialog"
import { NoticeBand, type NoticeTone } from "../primitives/notice"
import { Skeleton } from "../primitives/skeleton"
import { RefusalText } from "../refusal"
import { isFocusElsewhere, useReturnFocus } from "../return-focus"
import { registerCarrier, useNewRecordScopes } from "../selected-scope"
import {
  recordKeyOfValues,
  type RegisterKeyValue,
  type RegisterRecord,
} from "./open-record"
import { emptyRefusal, RecordField, stepStart } from "./record-field"
import { useRecordName } from "./record-name"
import { useRecordRights } from "./record-rights"
import { registerColumns, standardColumn, stepOf } from "./register-columns"

type Values = Readonly<Record<string, unknown>>

export interface RecordWindowProps extends Pick<
  DialogProps,
  "onClose" | "finalFocus" | "view"
> {
  /** Logical name of the register, one of the client catalog. */
  register: string
  /** The record to open; another one replaces it in the window that stands. */
  record: RegisterRecord
  /**
   * The dimensions the place of the window has already chosen: shown as values,
   * not as fields, and given to a new record. Read as the record opens.
   */
  pinned?: Readonly<Record<string, RegisterKeyValue>> | undefined
  /**
   * The record is saved under this key; once, and `onClose` follows. The period
   * of the key may have no fraction of a second: find the row by its values.
   */
  onWritten(this: void, key: Values): void
  /** The record of this key is deleted; once, and `onClose` follows. */
  onDeleted(this: void, key: Values): void
  /**
   * «Open it» of a key another record has. The owner asks the exit guards
   * first, as for any other record opened in the place of this one.
   */
  onOpen(this: void, record: RegisterRecord): void
}

/** Кінець форма каже сама: закрите в очікуванні вікно сховало б відмову. */
const keepOpen = () => {}

/**
 * The form of one record of an independent information register, a panel (or a
 * window) open while it is rendered: a new record, or a stored one to change and to delete.
 * `Esc` and «Close» go through the exit guard of the form. The scope of a new
 * record is the selected one. Without the right to write it only shows the
 * record. Needs what `RegisterHost` needs; not exported from `simetra/ui`.
 */
export function RecordWindow(props: RecordWindowProps): ReactElement {
  const { register, record, onClose, finalFocus, view = "panel" } = props
  const entry = useCatalogIndex().registerByRef.get(register)!
  const { title } = useTexts()
  return createElement(
    HostWindow,
    {
      label: title(`catalog.${register}`, entry.title, entry.name),
      view,
      subject: JSON.stringify(record),
      onClose,
      onSaved: keepOpen,
      finalFocus,
    },
    createElement(ScopedRecord, { ...props, entry })
  )
}

type RecordProps = RecordWindowProps & { entry: CatalogEntryRegister }

/** The scope of the record, and the reason when a new one has none. */
function ScopedRecord(props: RecordProps): ReactElement {
  const { register, record, entry, pinned } = props
  const catalog = useCatalogIndex()
  const writer = useWriter()
  const carrier = registerCarrier(entry, catalog)
  const selected = useNewRecordScopes()(entry)
  const [chosen, setChosen] = useState(selected.scope)
  const { message, title } = useTexts()
  const own = {
    ...("key" in record ? record.key : record.initial),
    ...pinned,
  }
  const given = carrier && own[carrier.attribute]
  const scope = typeof given === "string" ? given : chosen
  const isNew = "initial" in record
  if (isNew && scope === undefined && chosen !== selected.scope)
    setChosen(selected.scope)
  if (isNew && scope === undefined && selected.missing !== undefined) {
    const { kind, name, title: own } = selected.missing
    return createElement(
      Frame,
      { entry, name: message("card.new") },
      createElement(Notices, {
        text: `${message("state.chooseScope")}: ${title(
          `catalog.${kind}.${name}`,
          own,
          name
        )}`,
      })
    )
  }
  return createElement(RecordForm, {
    ...props,
    key: draftOwner(writer, register, JSON.stringify([record, scope])),
    own,
    scope: carrier === undefined ? null : { ...carrier, value: scope },
    // Незаймана форма йде за вибором; у зміненої скоуп той, з яким її відкрито.
    onReopen:
      isNew && given === undefined && selected.scope !== scope
        ? () => setChosen(selected.scope)
        : undefined,
  })
}

/** The heading of the form and what stands under it. */
function Frame(props: {
  entry: CatalogEntryRegister
  name: string | undefined
  root?: RefObject<HTMLDivElement | null>
  state?: string
  onFocus?: ReturnType<typeof useReturnFocus>
  children?: ReactNode
}): ReactElement {
  const { entry, name, root, state, onFocus, children } = props
  const { title } = useTexts()
  const headingId = useId()
  const object = `${entry.kind}.${entry.name}`
  return createElement(
    "div",
    {
      ref: root,
      role: "group",
      "aria-labelledby": headingId,
      // Остання ціль фокусу, чий елемент зник.
      tabIndex: -1,
      className: "simetra-card simetra-record",
      "data-region": "record",
      "data-object": object,
      "data-state": state,
      onFocus,
    },
    createElement(RecordHeading, {
      ...{ id: headingId, name, marks: null, menu: null },
      over: title(`catalog.${object}`, entry.title, entry.name),
    }),
    children
  )
}

interface Notice {
  readonly text?: string | undefined
  readonly tone?: NoticeTone | undefined
  readonly actions?: ReactNode
  readonly refusal?: CardWriteError | undefined
  readonly refusalActions?: ReactNode
  /** The register: a conflict of another object has its own text. */
  readonly object?: CatalogEntryRegister
}

/** The state of the form and its refusal: two live regions that always stand. */
function Notices(props: Notice): ReactElement {
  const { text, tone, actions, refusal, refusalActions, object } = props
  return createElement(
    "div",
    { className: "simetra-record__notices" },
    createElement(NoticeBand, {
      tone,
      children: createElement("div", { role: "status" }, text),
      actions,
    }),
    createElement(NoticeBand, {
      tone: refusal === undefined ? undefined : "danger",
      ...(refusal === undefined ? {} : { code: refusal.code }),
      children: createElement(
        "div",
        { role: "alert" },
        refusal === undefined
          ? null
          : createElement(RefusalText, {
              error: refusal,
              ...(object === undefined ? {} : { object }),
            })
      ),
      actions: refusalActions,
    })
  )
}

const NONE: ReadonlySet<string> = new Set()

/** What a question about a deletion shows and what the consent runs: one state. */
interface Removal {
  readonly values: Values
  readonly run: () => boolean
}

function RecordForm(
  props: RecordProps & {
    /** The key of the record, or what a new one starts with. */
    own: Values
    /** `null` — the register has no scope. */
    scope: {
      readonly attribute: string
      readonly kind: string
      readonly value: string | undefined
    } | null
    /** Another scope is selected: opens an untouched form anew in it. */
    onReopen: (() => void) | undefined
  }
): ReactElement {
  const { register, record, entry, pinned = {}, scope, onReopen } = props
  const catalog = useCatalogIndex()
  const timezone = useTimeZone()
  const writer = useWriter()
  const { message } = useTexts()
  const rights = useRecordRights(register, scope?.value ?? null)
  const columns = useMemo(
    () => registerColumns(entry, message),
    [entry, message]
  )
  const step = stepOf(entry)
  const periodName = standardColumn(entry, "period")?.name
  const [form] = useState(() => {
    const start = (moment: string) =>
      step === undefined ? undefined : stepStart(moment, step, timezone)
    const carried =
      scope?.value === undefined ? {} : { [scope.attribute]: scope.value }
    return createRecordForm({
      ...{ register: entry, rights, periodStart: start },
      target:
        "key" in record
          ? { key: { ...carried, ...record.key } }
          : {
              initial: {
                ...attributeDefaults(entry.records?.columns ?? []),
                ...(periodName === undefined
                  ? {}
                  : { [periodName]: start(new Date().toISOString()) }),
                ...props.own,
                ...carried,
              },
            },
      write: (operations) => writer.writeRecords(register, operations),
    })
  })
  const state = useSyncExternalStore(
    form.subscribe,
    form.getState,
    form.getState
  )
  const server = state.state === "foreign" ? state.server : undefined
  const name = useRecordName(entry, columns, [state.seen, server, state.values])

  const root = useRef<HTMLDivElement | null>(null)
  const refreshes = useRef(new Set<() => void>())
  const refresh = () => {
    for (const read of [...refreshes.current]) read()
  }
  const leaving = useNavigation().useLeaving()
  useBlockedInput(root, leaving)
  const onFocus = useReturnFocus(() => () => [root.current])
  const question = useExitQuestion({
    atRisk: form.atRisk,
    closed: () => form.getState().state === "purged",
  })
  // Після питання про вихід: вихід, що чекав запису, іде першим, і власник
  // бачить закриття вже нового місця.
  useEnd(state, props)

  const isUntouched =
    ["editing", "purged"].includes(state.state) && state.edited.size === 0
  useLayoutEffect(() => {
    if (isUntouched) onReopen?.()
  }, [isUntouched, onReopen])

  // Причину недописаного кажуть, коли людина пішла з поля, а не з першої літери.
  const [typing, setTyping] = useState<string>()
  const [removal, setRemoval] = useState<Removal>()
  // Значення запису не переживають права на нього й тут.
  if (removal !== undefined && state.state === "purged") setRemoval(undefined)
  /** Обов'язкові поля, без яких не збережено: їх ще не заповнено. */
  const [empty, setEmpty] = useState<ReadonlySet<string>>(NONE)
  const errorAt = (field: string): CardWriteError | undefined =>
    (typing === field ? undefined : state.errors[field]) ??
    (empty.has(field) && (state.values[field] ?? null) === null
      ? emptyRefusal(field)
      : undefined) ??
    (state.state === "refused" && state.places.includes(field)
      ? state.error
      : undefined)
  const modeOf = ({ name, attribute }: FieldColumn) => {
    const isShown =
      !state.writable ||
      Object.hasOwn(pinned, name) ||
      !isEditableType(attribute, catalog) ||
      // Правка стерла б наосліп значення, якого застосунок не знає.
      (state.seen !== undefined && state.seen[name] === undefined)
    return isShown ? "view" : state.open ? "edit" : "closed"
  }
  const foot = useRef<HTMLDivElement | null>(null)
  const askFocus = useRefusedFocus(
    root,
    foot,
    columns.find(({ name }) => errorAt(name) !== undefined)?.name,
    state
  )
  const onSave = () => {
    setTyping(undefined)
    askFocus()
    const missing = columns.filter(
      (column) =>
        modeOf(column) === "edit" &&
        requiredFor(column.attribute) === "save" &&
        (state.values[column.name] ?? null) === null &&
        // Порожнє в наявному записі, якого не чіпали, правці не заважає.
        (state.seen === undefined || state.edited.has(column.name))
    )
    // Той самий текст, що дав би сервер, але без спроби запису. Не введенням:
    // людина нічого не ввела, і вихід про це не питає.
    setEmpty(new Set(missing.map(({ name }) => name)))
    if (missing.length === 0) form.save()
  }
  const run = (act: (() => boolean) | undefined) =>
    act && (() => void (leaving || act()))

  const rowScope: RowScope | null | undefined =
    scope === null
      ? null
      : scope.value === undefined
        ? undefined
        : { kind: scope.kind, value: scope.value }
  return createElement(
    Frame,
    {
      ...{ entry, root, onFocus, state: state.state },
      name:
        state.state === "purged"
          ? undefined
          : state.seen !== undefined
            ? name.key(state.seen)
            : "key" in record
              ? undefined
              : message("card.new"),
    },
    // Права — раніше за знімки того самого кадру: ефекти йдуть за порядком
    // дітей.
    createElement(RightsFeed, { form, rights }),
    state.reads.map((key) =>
      createElement(RecordFeed, {
        key: JSON.stringify(key),
        ...{ form, entry, reads: state.reads, record: key },
        refreshes: refreshes.current,
      })
    ),
    state.state === "purged" ||
      (state.state === "gone" && state.edited.size === 0)
      ? null
      : state.state === "loading"
        ? state.readError === undefined
          ? createElement(
              "div",
              { className: "simetra-card__loading" },
              createElement(Skeleton, { lines: 6 })
            )
          : null
        : createElement(
            "div",
            { className: "simetra-card__fields" },
            columns.map((column) =>
              createElement(RecordField, {
                key: column.name,
                ...{ register, column, rowScope },
                step: column.name === periodName ? step : undefined,
                values: state.values,
                nameOf: name.value,
                mode: modeOf(column),
                unknown:
                  state.seen !== undefined &&
                  state.values[column.name] === undefined,
                error: errorAt(column.name),
                server:
                  state.state === "foreign" &&
                  state.differs.includes(column.name)
                    ? server
                    : undefined,
                onInput(name, value, error, done) {
                  if (leaving) return
                  setTyping(done === true ? undefined : name)
                  form.change(name, value, error)
                },
                onCommit: () => setTyping(undefined),
              })
            )
          ),
    createElement(
      "div",
      { ref: foot, className: "simetra-record__foot" },
      createElement(Status, {
        ...{ state, entry, refresh, columns, run },
        isNew: "initial" in record,
        onOpen: props.onOpen,
        onRemove: setRemoval,
      }),
      createElement(Actions, {
        state,
        onSave,
        onRemove: () => {
          const { seen, remove } = state
          if (seen !== undefined && remove !== undefined)
            setRemoval({ values: seen, run: remove })
        },
      })
    ),
    question.asking
      ? createElement(QuestionDialog, {
          about: "exit",
          text: ["exit.text"],
          onStay: question.stay,
          onLeave: question.leave,
        })
      : removal !== undefined
        ? createElement(QuestionDialog, {
            about: "remove",
            subject: name.whole(removal.values),
            text: ["remove.text"],
            onStay: () => setRemoval(undefined),
            onLeave() {
              setRemoval(undefined)
              run(removal.run)?.()
            },
          })
        : null
  )
}

/** Says once that the record is written or deleted, and closes the window. */
function useEnd(state: RecordFormState, props: RecordWindowProps): void {
  const isOver = useRef(false)
  useEffect(() => {
    // Власник прибирає вікно не в ту саму мить.
    if (isOver.current) return
    if (state.state !== "written" && state.state !== "deleted") return
    isOver.current = true
    if (state.state === "written") props.onWritten(state.key)
    else props.onDeleted(state.key)
    props.onClose()
  })
}

function RightsFeed(props: {
  form: RecordFormController
  rights: ReturnType<typeof useRecordRights>
}): null {
  const { form, rights } = props
  useLayoutEffect(() => form.setRights(rights), [form, rights])
  return null
}

/** The view of one record: every snapshot goes to the form as it is. */
function RecordFeed(props: {
  form: RecordFormController
  entry: CatalogEntryRegister
  reads: readonly Values[]
  record: Values
  refreshes: Set<() => void>
}): null {
  const { form, entry, reads, record, refreshes } = props
  const query = useMemo(() => {
    const conditions = Object.entries(record).map(
      ([attribute, value]): Filter =>
        value === null
          ? { attribute, op: "isNull" }
          : { attribute, op: "eq", value }
    )
    const [first] = conditions
    return {
      register: { kind: entry.kind, name: entry.name },
      source: "records" as const,
      ...(first === undefined
        ? {}
        : { where: conditions.length === 1 ? first : { and: conditions } }),
    }
  }, [entry, record])
  const view = useResult({ query })
  // Новий набір ключів просить поточні знімки всіх, тож `reads` — причина.
  useLayoutEffect(() => form.read(record, view), [form, reads, record, view])
  const { refresh } = view
  useLayoutEffect(() => {
    refreshes.add(refresh)
    return () => void refreshes.delete(refresh)
  }, [refreshes, refresh])
  return null
}

/**
 * Puts the focus on the first refused field after a write the person asked for,
 * unless they have gone on typing. Returns what the write calls first.
 */
function useRefusedFocus(
  root: RefObject<HTMLElement | null>,
  /** What holds the buttons. */
  actions: RefObject<HTMLElement | null>,
  refused: string | undefined,
  { state }: RecordFormState
): () => void {
  const isAsked = useRef(false)
  useLayoutEffect(() => {
    if (!isAsked.current || state === "writing" || state === "checking") return
    isAsked.current = false
    if (
      refused === undefined ||
      isFocusElsewhere(root.current, actions.current)
    )
      return
    ;[
      ...(root.current?.querySelectorAll<HTMLElement>("[data-field-slot]") ??
        []),
    ]
      .find((slot) => slot.dataset.fieldSlot === refused)
      ?.querySelector<HTMLElement>("[data-field]")
      ?.focus()
  })
  return () => {
    isAsked.current = true
  }
}

/** What the state of the form says over the buttons, and the choice it asks. */
function Status(props: {
  state: RecordFormState
  entry: CatalogEntryRegister
  columns: readonly FieldColumn[]
  /** The window was opened to add a record. */
  isNew: boolean
  refresh(this: void): void
  run(act: (() => boolean) | undefined): (() => void) | undefined
  onOpen(this: void, record: RegisterRecord): void
  onRemove(this: void, removal: Removal): void
}): ReactElement {
  const { state, entry, columns, refresh, run, onOpen, onRemove } = props
  const { message } = useTexts()
  const button = (key: MessageKey, onClick: (() => void) | undefined) =>
    onClick === undefined
      ? null
      : createElement(Button, { key, onClick }, message(key))
  const said = (
    key: MessageKey,
    tone?: NoticeTone,
    ...actions: ReactNode[]
  ): Notice => ({ text: message(key), tone, actions })
  const noticeOf = (): Notice => {
    switch (state.state) {
      case "loading":
        return state.readError === undefined
          ? said("state.loading")
          : {
              refusal: state.readError,
              refusalActions: button("action.retry", refresh),
            }
      case "editing":
        return state.notWritten === undefined
          ? {}
          : said(
              state.notWritten === "remove"
                ? "record.notDeleted"
                : "record.notWritten",
              "warning"
            )
      case "writing":
        return said(
          state.action === "remove" ? "record.deleting" : "state.pending"
        )
      case "checking":
        return said("record.checking")
      case "unknown":
        return said(
          "record.unknown",
          "warning",
          button("action.checkAgain", refresh)
        )
      case "foreign": {
        const { action, keepMine, takeTheirs, keepRecord } = state
        const isRemoval = action === "remove"
        return said(
          "record.foreign",
          "warning",
          isRemoval
            ? // Видаляє інші значення, ніж ті, на які людина погодилась.
              button(
                "action.delete",
                keepMine &&
                  (() => onRemove({ values: state.server, run: keepMine }))
              )
            : button("action.keepMine", run(keepMine)),
          button(
            isRemoval ? "remove.stay" : "action.takeTheirs",
            run(isRemoval ? keepRecord : takeTheirs)
          )
        )
      }
      case "keyTaken": {
        const key = recordKeyOfValues(entry, state.key)
        return said(
          standardColumn(entry, "period") === undefined
            ? "record.keyTaken"
            : stepOf(entry) === "day"
              ? "record.keyTakenOnDate"
              : "record.keyTakenOnPeriod",
          "warning",
          button("action.openIt", key && (() => onOpen({ key })))
        )
      }
      case "gone":
        return said(
          "record.gone",
          "warning",
          button("action.createAgain", run(state.keepMine))
        )
      case "refused":
        // Поле каже причину саме.
        return columns.some(({ name }) => state.places.includes(name))
          ? {}
          : { refusal: state.error }
      case "purged":
        return said(
          "state.purged",
          "danger",
          button("action.reloadPage", () => window.location.reload())
        )
      case "written":
      case "deleted":
        return {}
    }
  }
  const notice = noticeOf()
  // Записати вже не можна, а людина прийшла писати: кнопок немає, тож причину
  // каже текст, хоч би що ще казав стан.
  const isDenied =
    !state.writable &&
    (props.isNew || state.edited.size > 0) &&
    DECIDED.has(state.state)
  return createElement(Notices, {
    ...notice,
    ...(isDenied
      ? {
          tone: "warning" as const,
          text: [notice.text, message("outcome.forbidden")]
            .filter((one) => one !== undefined)
            .join(". "),
        }
      : {}),
    object: entry,
  })
}

/** The states that wait for the user, not for an answer. */
const DECIDED: ReadonlySet<RecordFormState["state"]> = new Set([
  ...(["editing", "unknown", "foreign"] as const),
  ...(["keyTaken", "gone", "refused"] as const),
])

/** «Save» and «Delete»; none without the right to write. */
function Actions(props: {
  state: RecordFormState
  onSave(this: void): void
  onRemove(this: void): void
}): ReactElement | null {
  const { state, onSave, onRemove } = props
  const { message } = useTexts()
  const reasonId = useId()
  if (!state.writable || ["loading", "gone", "purged"].includes(state.state))
    return null
  const writing = state.state === "writing" ? state.action : undefined
  const isBlocked =
    state.saveBlocked !== undefined || state.removeBlocked !== undefined
  return createElement(
    "div",
    { className: "simetra-card__actions" },
    createElement(
      Button,
      {
        ...{ variant: "primary", "data-action": "save", onClick: onSave },
        busy: writing === "save",
        disabled: !state.canSave,
        "aria-describedby":
          state.saveBlocked === undefined ? undefined : reasonId,
      },
      message("action.save")
    ),
    state.seen === undefined
      ? null
      : createElement(
          Button,
          {
            ...{ "data-action": "delete", onClick: onRemove },
            busy: writing === "remove",
            disabled: state.remove === undefined,
            "aria-describedby":
              state.removeBlocked === undefined ? undefined : reasonId,
          },
          message("action.delete")
        ),
    isBlocked
      ? createElement(
          "span",
          { id: reasonId, className: "simetra-record__reason" },
          message("record.unknownValue")
        )
      : null
  )
}
