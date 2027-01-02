import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useCanEach } from "simetra/data/react"
import {
  COLUMN_WIDTH_MAX,
  COLUMN_WIDTH_MIN,
  type ConditionKind,
  type DocumentBody,
  type DocumentKind,
  type ScreenChoice,
  type TableChoice,
} from "simetra/model"
import type { FieldColumn } from "../fields"
import type { ChosenDocumentChoice } from "../settings/chosen-document"
import type { ChosenState } from "../settings/chosen-document-rules"
import type { SettingsError } from "../settings/documents"
import { useEditableKinds } from "./condition-draft"
import { chosenColumns, showing, type OfferedColumns } from "./list-columns"
import {
  screenBody,
  screenFields,
  settingKind,
  settingTitle,
  showingFields,
  withoutScreen,
  type DeclaredField,
  type ListTableChoice,
  type OfferedFields,
  type ScreenField,
} from "./screen-choice"
import {
  LIST_LOOK,
  chosenLook,
  shownLook,
  type LookChoice,
  type TableLook,
} from "./table-look"

/** Why the choice cannot be changed now, and what a person can do about it. */
export type ChoiceProblem =
  | { readonly kind: "damaged"; readonly reset: () => void }
  | { readonly kind: "format-unknown" }
  | {
      readonly kind: "not-read"
      readonly error: SettingsError
      readonly retry: (() => void) | undefined
    }
  | {
      readonly kind: "not-saved"
      readonly error: SettingsError
      readonly retry: () => void
    }

/**
 * When a change is written: `"now"` — a finished action, `"after-pause"` — one
 * step of a series, such as a key held down.
 */
export type SaveTime = "now" | "after-pause"

/** Widths in px by the id of the attribute. */
export type ColumnWidths = Readonly<Record<string, number>>

/** The choice a document body holds: of one table or of several. */
export interface ChoiceForm<K extends DocumentKind, S> {
  /** The choice of a person who has changed nothing. */
  readonly empty: S
  read(body: DocumentBody<K>): S
  /** `undefined` — nothing is chosen: the document is taken out. */
  write(state: S): DocumentBody<K> | undefined
}

/** One choice and its one writer. */
export interface ChoiceWriter<S> {
  /**
   * What is chosen now; `undefined` — it is still being read. A person known to
   * have no right to keep a choice does not wait: nothing is chosen until then.
   */
  readonly state: S | undefined
  /** The choice with every change made so far, also before the next frame. */
  now(): S
  readonly problem: ChoiceProblem | undefined
  /**
   * Changes the latest choice, shown at once; `undefined` — nothing keeps it
   * now.
   */
  readonly change:
    ((next: (latest: S) => S, when: SaveTime) => void) | undefined
  /** Writes what has changed since the last write; nothing — does nothing. */
  save(): void
}

/** What a person chose for one table, and what changes it. */
export interface ListChoice {
  /** The columns to show; `undefined` — the choice is still being read. */
  readonly columns: readonly FieldColumn[] | undefined
  /** The widths a person set, also of the columns not shown now. */
  readonly widths: ColumnWidths
  /** The look of the table: what the person chose over the usual one. */
  readonly look: TableLook
  /**
   * Sets the widths of the named columns, whole px within the limits. With
   * nothing to keep them they stay until the screen is closed.
   */
  setWidths(widths: ColumnWidths, when: SaveTime): void
  readonly problem: ChoiceProblem | undefined
  /** What changes the choice; `undefined` — nothing keeps it now. */
  readonly edit:
    | {
        /** Shows the columns at once and writes them after a pause. */
        show(columns: readonly FieldColumn[]): void
        /** Writes at once what waits for the pause; nothing — does nothing. */
        save(): void
        /** Returns the usual columns and widths at once; the rest stays. */
        reset(): void
        /** Sets the named fields of the look at once; the rest stay. */
        setLook(look: LookChoice): void
        /** Returns the usual look at once; the rest stays. */
        resetLook(): void
        /** What changes the fields over the table; the table of a card has none. */
        readonly screen?: ScreenEdit
      }
    | undefined
}

/** What changes the fields over a list; `save` of the choice writes at once. */
export interface ScreenEdit {
  /** Shows these fields, in this order, at once and writes them after a pause. */
  show(columns: readonly FieldColumn[]): void
  /** Sets the kind of condition of the field at once; `id` is of the attribute. */
  setKind(id: string, kind: ConditionKind): void
  /** Sets the title, an empty one — the usual; written after a pause. */
  setTitle(id: string, title: string): void
  /** Returns the declared fields, kinds and titles at once; the rest stays. */
  reset(): void
  /** The person has chosen something of the fields: {@link reset} has what to do. */
  readonly isChanged: boolean
}

/** What a person chose for a list: also the fields over it. */
export interface ListScreenChoice extends ListChoice {
  /** The fields over the list; `undefined` — the choice is still being read. */
  readonly fields: readonly ScreenField[] | undefined
}

/** Скільки чекати після останньої зміни: перестановка — це кілька натисків. */
const SAVE_PAUSE_MS = 1_000

/** No widths: every column has its usual one. */
export const NO_WIDTHS: ColumnWidths = {}

/** Зміна цього екрана, накладена на прочитане. */
interface OwnChange<S> {
  readonly apply: (latest: S) => S
  /** Її записано; прочитане, яке екран показував у ту мить. */
  readonly writtenAt?: string
}

/** Яке тіло прочитано: змінюється з кожним записом, хоч би хто його зробив. */
const momentOf = <K extends DocumentKind>(current: ChosenState<K>): string =>
  JSON.stringify(
    current.state === "ready"
      ? [current.id, current.base.versionEpoch, current.base.version]
      : current.state === "none"
        ? [current.reason]
        : [current.state]
  )

/**
 * The choice kept in one document. What the person has just chosen stays on
 * the screen whatever happens to the write, and once it is written gives way to
 * the next body read: another list or card of the page may have changed it.
 * `change` takes a function that gives the same result when applied twice.
 * `form` is a stable value.
 */
export function useChoiceWriter<K extends DocumentKind, S>(
  choice: ChosenDocumentChoice<K>,
  form: ChoiceForm<K, S>
): ChoiceWriter<S> {
  /**
   * Зміни цього екрана по черзі, а не готове тіло: тіло перекрило б те, що
   * записав інший список чи картка цієї сторінки. Записана зміна лишається,
   * доки прочитане не зрушило: доти воно може бути ще старим. Якщо воно вже
   * нове, накладена вдруге зміна нічого не міняє.
   */
  const [changes, setChanges] = useState<readonly OwnChange<S>[]>([])
  const changesNow = useRef(changes)
  const keepChanges = useCallback((next: readonly OwnChange<S>[]) => {
    changesNow.current = next
    setChanges(next)
  }, [])

  // Перечитування не скидає показаного: доки воно йде, діє прочитане раніше.
  // Збій теж: зміни, накладені на порожнє, загубили б решту тіла.
  const held =
    choice.current.state === "reading" ||
    (choice.current.state === "failed" && changes.length > 0)
  const [settled, setSettled] = useState<ChosenState<K>>(choice.current)
  if (!held && choice.current !== settled) setSettled(choice.current)
  const current = held ? settled : choice.current
  const moment = momentOf(current)
  const base = useMemo(
    () => (current.state === "ready" ? form.read(current.body) : form.empty),
    [current, form]
  )
  const shown = useMemo(
    () => pending(changes, moment).reduce((all, { apply }) => apply(all), base),
    [changes, moment, base]
  )
  const readNow = useRef({ moment, base })
  const now = useCallback(
    () =>
      pending(changesNow.current, readNow.current.moment).reduce(
        (all, { apply }) => apply(all),
        readNow.current.base
      ),
    []
  )

  const [failed, setFailed] = useState<{
    error: SettingsError
    retry: () => void
  }>()

  const [right] = useCanEach(
    "create",
    choice.available ? [{ object: choice.object }] : []
  )
  // Без права запис однаково відмовлять; доки права невідомі, судить база.
  const keeps = choice.available && right !== "denied"
  const set = keeps ? choice.set : undefined
  const clear = keeps ? choice.clear : undefined
  const seen = useMemo(
    () =>
      current.state === "ready"
        ? { id: current.id, base: current.base }
        : current.state === "none" && current.reason === undefined
          ? null
          : undefined,
    [current]
  )

  // До малювання: відкинуте не має повернутись, коли прочитане стане колишнім.
  useLayoutEffect(() => {
    readNow.current = { moment, base }
    const left = pending(changesNow.current, moment)
    if (left.length < changesNow.current.length) keepChanges(left)
  }, [moment, base, keepChanges])

  const unsaved = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** Номер останньої дії: збій старішої вже нічого не каже й не вертає. */
  const turn = useRef(0)
  const save = useCallback(() => {
    clearTimeout(timer.current)
    if (!unsaved.current) return
    if (set === undefined || clear === undefined) return
    const mine = ++turn.current
    unsaved.current = false
    setFailed(undefined)
    const written = pending(changesNow.current, moment)
    const body = form.write(
      written.reduce((all, { apply }) => apply(all), base)
    )
    void (body === undefined ? clear(seen) : set(body, seen)).then((done) => {
      if (done.ok)
        keepChanges(
          changesNow.current.map((one) =>
            written.includes(one)
              ? { ...one, writtenAt: readNow.current.moment }
              : one
          )
        )
      if (done.ok || mine !== turn.current) return
      unsaved.current = true
      setFailed({ error: done.error, retry: () => latest.current() })
    })
  }, [set, clear, seen, form, base, moment, keepChanges])
  // Пауза, повтор і зникнення екрана пишуть тим, що діє в ту мить.
  const latest = useRef(save)
  useLayoutEffect(() => {
    latest.current = save
  }, [save])
  // Зі сторінки пішли раніше, ніж минула пауза.
  useEffect(() => () => latest.current(), [])

  const change = useCallback(
    (next: (latest: S) => S, when: SaveTime) => {
      keepChanges([...changesNow.current, { apply: next }])
      turn.current++
      unsaved.current = true
      clearTimeout(timer.current)
      if (when === "now") latest.current()
      else timer.current = setTimeout(() => latest.current(), SAVE_PAUSE_MS)
    },
    [keepChanges]
  )
  const flush = useCallback(() => latest.current(), [])

  const problem = ((): ChoiceProblem | undefined => {
    if (failed !== undefined) return { kind: "not-saved", ...failed }
    if (pending(changes, moment).length > 0) return undefined
    if (current.state === "failed")
      return { kind: "not-read", error: current.error, retry: current.retry }
    if (current.state !== "none" || current.reason === undefined)
      return undefined
    return current.reason === "damaged"
      ? { kind: "damaged", reset: () => change(() => form.empty, "now") }
      : { kind: "format-unknown" }
  })()

  // Хто зберегти вибір не може, того й не чекає: типові колонки діють одразу.
  const state = current.state === "reading" && keeps ? undefined : shown
  const closed =
    state === undefined ||
    (problem !== undefined && problem.kind !== "not-saved")
  return {
    state,
    now,
    problem,
    change: keeps && !closed ? change : undefined,
    save: flush,
  }
}

/** Зміни, яких прочитане ще може не мати. */
const pending = <S>(
  changes: readonly OwnChange<S>[],
  moment: string
): readonly OwnChange<S>[] =>
  changes.filter(
    ({ writtenAt }) => writtenAt === undefined || writtenAt === moment
  )

/** What nothing keeps: it acts as long as its owner is shown. */
export interface Session<T> {
  readonly shown: T
  /** The latest value, also before the next frame. */
  now(): T
  set(next: T): void
}

/** `now` and `set` stay the same between renders. */
export function useSession<T>(initial: T): Session<T> {
  const [shown, setShown] = useState(initial)
  const latest = useRef(initial)
  const now = useCallback(() => latest.current, [])
  const set = useCallback((next: T) => {
    latest.current = next
    setShown(next)
  }, [])
  return { shown, now, set }
}

/**
 * The choice of one table out of what a writer keeps. `offered` is a stable
 * value: the columns are computed again with another one. `session` holds the
 * widths nothing keeps; its owner says how long they live. `usualLook` is the
 * look of a table of this kind nobody has changed.
 */
export function useTableChoice<S extends TableChoice>(
  offered: OfferedColumns,
  { state, now, problem, change, save }: ChoiceWriter<S>,
  {
    shown: session,
    now: sessionNow,
    set: keepInSession,
  }: Session<ColumnWidths>,
  usualLook: TableLook
): ListChoice {
  // За змістом, а не за посиланням: зміна вигляду чи ширини й прочитане тіло
  // дають новий масив, а ті самі колонки не мають малювати рядків наново.
  const ids = state?.columns && JSON.stringify(state.columns)
  const reading = state === undefined
  const columns = useMemo(
    () =>
      reading
        ? undefined
        : ids === undefined
          ? offered.usual
          : chosenColumns(offered, JSON.parse(ids) as string[]).shown,
    [offered, reading, ids]
  )

  const stored = state?.widths
  const widths = useMemo(
    () => ({ ...stored, ...session }) satisfies ColumnWidths,
    [stored, session]
  )

  const setWidths = useCallback(
    (next: ColumnWidths, when: SaveTime) => {
      const all = { ...sessionNow(), ...wholeWidths(next) }
      if (change === undefined) return keepInSession(all)
      if (Object.keys(all).length === 0) return
      // Далі їх тримає вибір: стара ширина екрана не має перекрити нової.
      keepInSession(NO_WIDTHS)
      change(
        (latest) => ({ ...latest, widths: { ...latest.widths, ...all } }),
        when
      )
    },
    [change, sessionNow, keepInSession]
  )

  const edit = useMemo(
    () =>
      change && {
        show(next: readonly FieldColumn[]) {
          change(showing(offered, now(), next), "after-pause")
        },
        save,
        reset() {
          keepInSession(NO_WIDTHS)
          change(
            (latest) => ({ ...latest, columns: undefined, widths: undefined }),
            "now"
          )
        },
        setLook(look: LookChoice) {
          change(
            (latest) => ({ ...latest, look: { ...latest.look, ...look } }),
            "now"
          )
        },
        resetLook() {
          change((latest) => ({ ...latest, look: undefined }), "now")
        },
      },
    [change, offered, now, save, keepInSession]
  )

  return {
    columns,
    widths,
    look: shownLook(usualLook, state?.look),
    setWidths,
    problem:
      problem?.kind === "damaged"
        ? {
            kind: "damaged",
            reset() {
              keepInSession(NO_WIDTHS)
              problem.reset()
            },
          }
        : problem,
    edit,
  }
}

/** The widths of a table nothing keeps: they act while it is shown. */
export function useScreenWidths(): Pick<ListChoice, "widths" | "setWidths"> {
  const { shown, now, set } = useSession(NO_WIDTHS)
  const setWidths = useCallback(
    (next: ColumnWidths) => set({ ...now(), ...wholeWidths(next) }),
    [now, set]
  )
  return { widths: shown, setWidths }
}

/** Ширини, які прийме схема: за дробове число вона відмовила б усьому тілу. */
const wholeWidths = (widths: ColumnWidths): ColumnWidths =>
  Object.fromEntries(
    Object.entries(widths).map(([id, width]) => [
      id,
      Math.min(COLUMN_WIDTH_MAX, Math.max(COLUMN_WIDTH_MIN, Math.round(width))),
    ])
  )

/** The choice of one table as a body holds it; `undefined` — nothing is chosen. */
export const tableBody = ({
  columns,
  widths,
  look: kept,
}: TableChoice): TableChoice | undefined => {
  const look = chosenLook(kept)
  return columns === undefined && widths === undefined && look === undefined
    ? undefined
    : {
        ...(columns && { columns }),
        ...(widths && { widths }),
        ...(look && { look }),
      }
}

const LIST_FORM: ChoiceForm<"listVariant", ListTableChoice> = {
  empty: {},
  read: (body) => ({
    columns: body.columns,
    widths: body.format === 1 ? undefined : body.widths,
    look: body.format === 3 || body.format === 4 ? body.look : undefined,
    screen: body.format === 4 ? body.screen : undefined,
  }),
  write: (choice) => {
    const table = tableBody(choice)
    const screen = screenBody(choice.screen)
    return table === undefined && screen === undefined
      ? undefined
      : {
          kind: "listVariant",
          format: 4,
          ...table,
          ...(screen && { screen }),
        }
  },
}

const NOTHING_DECLARED: readonly DeclaredField[] = []

/**
 * The columns of a list, their widths and the fields over it by the choice of
 * the person. `declared` is a stable value.
 */
export function useListChoice(
  offered: OfferedColumns,
  choice: ChosenDocumentChoice<"listVariant">,
  declared: readonly DeclaredField[] = NOTHING_DECLARED
): ListScreenChoice {
  const writer = useChoiceWriter(choice, LIST_FORM)
  // Ширини без сховища діють поверх вибору, доки список відкрито.
  const session = useSession(NO_WIDTHS)
  const table = useTableChoice(offered, writer, session, LIST_LOOK)
  const { state, now, change } = writer
  const { available } = offered
  const kindsOf = useEditableKinds()
  const offeredFields = useMemo<OfferedFields>(
    () => ({ available, declared, kindsOf }),
    [available, declared, kindsOf]
  )

  // За змістом, як і колонки: зміна ширини чи вигляду полів не чіпає.
  const kept = state?.screen && JSON.stringify(state.screen)
  const isChanged = screenBody(state?.screen) !== undefined
  const reading = state === undefined
  const fields = useMemo(
    () =>
      reading
        ? undefined
        : screenFields(
            offeredFields,
            kept === undefined ? undefined : (JSON.parse(kept) as ScreenChoice)
          ),
    [offeredFields, reading, kept]
  )

  const screen = useMemo<ScreenEdit | undefined>(
    () =>
      change && {
        show: (next) =>
          change(showingFields(offeredFields, now(), next), "after-pause"),
        setKind: (id, kind) => change(settingKind(id, kind), "now"),
        setTitle: (id, title) => change(settingTitle(id, title), "after-pause"),
        reset: () => change(withoutScreen, "now"),
        isChanged,
      },
    [change, offeredFields, now, isChanged]
  )
  const { edit: tableEdit } = table
  const edit = useMemo(
    () => tableEdit && screen && { ...tableEdit, screen },
    [tableEdit, screen]
  )
  return { ...table, fields, edit }
}
