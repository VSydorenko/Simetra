import type { FillOutcome } from "simetra/data"
import type { FillCause, FillChange } from "simetra/model"
import {
  dayWithoutTime,
  encodeWrittenValue,
  sameFieldValue,
  sectionLineFields,
  standardAttribute,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntrySection,
  type CommandError,
} from "simetra/model"
import { entryOf, type Draft, type DraftLine } from "./draft"
import type { FormContent } from "./form-controller"
import type { FormHost } from "./form-handler"
import { sentLines } from "./line-changes"
import type { Line } from "./lines"

/*
 * Запит `fill`: залежні значення, яким потрібен сервер (модель інтерфейсу §5.11
 * «Запит `fill`»). Модуль вирішує, коли питати, чи відповідь ще про цю чернетку
 * і що робити з «Зберегти», натиснутим у дорозі. Чернетки не має: її дає
 * контролер, як і виконавцеві обробника.
 */

/** What the form asks the `filling` hook of the object with. */
export interface FillAsk {
  /** `new` — the form of a new record opens; `change` — a person changed a value. */
  readonly cause: FillCause
  /** The key of the row; absent — the record is new, in the scope of the form. */
  readonly key?: string
  /** Every working value a write of this record takes; an erased one is `null`. */
  readonly content: FormContent
}

/** The values the server filled in. */
export type Filled = FillOutcome & { readonly status: "filled" }
/** Why the dependent values did not come. */
export type FillError = (FillOutcome & { readonly status: "refused" })["error"]

/** Where the dependent values of the server are, see {@link FormState.fill}. */
export interface FormFill {
  /**
   * `asking` — a request is on its way; `failed` — the last one brought nothing:
   * say `error` and offer `retry`.
   */
  readonly status: "idle" | "asking" | "failed"
  /**
   * The form of a new record is not filled yet: its fields only show values,
   * and nothing can be saved. After a failure only `retry` opens them.
   */
  readonly opening: boolean
  /**
   * The save or the post pressed meanwhile: it leaves with the answer. Show its
   * button at work. A failure, a new edit or a hidden row drops it: nothing is
   * written, and the person presses again.
   */
  readonly waits: "save" | "post" | undefined
  /**
   * A save that waited was dropped: say that nothing is written, until the next
   * press, or the edits are gone.
   */
  readonly dropped: boolean
  /** The request on its way was asked for by `retry`: say that it is. */
  readonly retrying: boolean
  readonly error: FillError | undefined
  readonly retry: (() => boolean) | undefined
}

export interface FillPorts {
  /**
   * `fill` of a data writer for the record of this form. Required when the
   * catalog says the object has `filling`. A cancelled call rejects.
   */
  fill?(
    ask: FillAsk,
    options: { readonly signal: AbortSignal }
  ): Promise<FillOutcome>
}

/** The controller that holds the draft now. */
interface Owner {
  host(): FormHost
  /** Someone listens: without a listener the row is not watched. */
  active(): boolean
  transition(run: () => void): void
}

export interface FillRunner {
  readonly view: FormFill
  /** The controller takes the form over: a new record goes on as a row. */
  attach(owner: Owner): void
  /** The person changed something: a kept save is not wanted any more. */
  typed(): void
  /**
   * A value was written, by the person or by the form code; `before` — what
   * stood there, `undefined` when it is not known or the line is new. `by` — the edit of
   * the person it comes from: the place itself when they entered it, another one
   * when the form code wrote it, none for the values of an added line.
   */
  mark(
    change: FillChange,
    revision: number,
    before: unknown,
    by: FillChange | undefined
  ): void
  /** Remembers the list; the result puts it back when the form code failed. */
  checkpoint(): () => void
  /** The line is gone with everything written in it. */
  forgetLine(section: string, rowId: string): void
  /** The person has completed the edit. */
  completed(): void
  /** The form code ran late: what it handled asks once more. */
  want(): void
  /** Asks, when there is what to ask and the form may ask now. */
  pump(): void
  /** Keeps the save until the answer; `false` — nothing is on its way. */
  keep(action: "save" | "post"): boolean
  /** An attempt wrote every edit up to the revision `sent`. */
  saved(sent: number): void
  /** The last listener left: the request is dropped, the list stays. */
  pause(): void
  /** The edits are gone. */
  clear(): void
  /** The record is gone: nothing will be filled. */
  close(): void
}

const IDLE: FormFill = Object.freeze({
  status: "idle",
  opening: false,
  waits: undefined,
  dropped: false,
  retrying: false,
  error: undefined,
  retry: undefined,
})
export const fillView = (runner: FillRunner | undefined): FormFill =>
  runner?.view ?? IDLE

const idOf = ({ section, rowId, attribute }: FillChange): string =>
  JSON.stringify([section, rowId, attribute])

/**
 * Whether two known values are one value of the attribute; an unknown one
 * (`undefined`) equals nothing.
 */
export const sameInput = (
  attribute: CatalogEntryAttribute,
  a: unknown,
  b: unknown
): boolean =>
  a !== undefined &&
  b !== undefined &&
  // День без часу рівний лише собі: момент того ж дня — інша правка.
  (dayWithoutTime(attribute, a) === undefined
    ? sameFieldValue(attribute, a, b)
    : a === b)

const valueAt = (
  host: FormHost,
  { section, rowId, attribute }: FillChange
): unknown =>
  entryOf(
    section === undefined
      ? host.header()
      : (host.lines(section).find(({ key }) => key === rowId)?.values ?? {}),
    attribute
  ) ?? null

const refusedLines = (draft: Draft, section: string) =>
  entryOf(draft.sections, section)?.errors ?? {}

/** The working values as a request carries them: what the codec refused is left out. */
function contentOf(entry: CatalogEntry, host: FormHost): FormContent {
  const header = host.header()
  const draft = host.draft()
  const values = Object.fromEntries(
    entry.attributes.flatMap((attribute) => {
      const { name } = attribute
      const value = entryOf(header, name)
      return host.takes(attribute) &&
        value !== undefined &&
        // Порожнього створення не називає, а порожньої дати з `autotime` не
        // бере жоден вхід: її ставить сервер.
        (value !== null ||
          (attribute.autotime !== true &&
            (host.key !== undefined || Object.hasOwn(draft.fields, name)))) &&
        entryOf(draft.fields, name)?.error === undefined
        ? [[name, value] as const]
        : []
    })
  )
  const sections = entry.tabularSections.flatMap((section) => {
    const lines = host.lines(section.name)
    // Нового запису порожня ТЧ не несе: корінь скоупу відхиляє й порожню.
    if (lines.length === 0 && host.key === undefined) return []
    const errors = refusedLines(draft, section.name)
    const sent = sentLines(section, lines).map((line, i) => {
      const refused = entryOf(errors, lines[i]!.key)
      return refused === undefined
        ? line
        : Object.fromEntries(
            Object.entries(line).filter(
              ([name]) => !Object.hasOwn(refused, name)
            )
          )
    })
    return [[section.name, sent] as const]
  })
  return {
    values,
    ...(sections.length === 0
      ? {}
      : { tabularSections: Object.fromEntries(sections) }),
  }
}

type SectionErrors = Readonly<
  Record<string, Readonly<Record<string, CommandError>>>
>

/**
 * The lines of a section after the answer `rows`; `undefined` — nothing is
 * different. A cell the answer leaves out stays, and so does an input the codec
 * refused: only the person knows what they meant.
 */
export function filledLines(
  section: CatalogEntrySection,
  rows: readonly Line[],
  lines: readonly DraftLine[],
  errors: SectionErrors = {},
  keeps: (rowId: string, attribute: string) => boolean = () => false
): { lines: readonly DraftLine[]; errors: SectionErrors } | undefined {
  const byKey = new Map(lines.map((line) => [line.key.toLowerCase(), line]))
  const written = new Set(sectionLineFields(section).map(({ name }) => name))
  const attributes = section.attributes.filter(({ name }) => written.has(name))
  const next = rows.map((row): DraftLine => {
    const key = String(row[section.keyName])
    const before = byKey.get(key.toLowerCase())
    const refused = entryOf(errors, before?.key ?? key) ?? {}
    const filled = attributes.flatMap((attribute) => {
      const { name } = attribute
      const value = entryOf(row, name)
      return value === undefined ||
        Object.hasOwn(refused, name) ||
        sameInput(
          attribute,
          before && (entryOf(before.values, name) ?? null),
          value
        ) ||
        (before !== undefined && keeps(before.key, name))
        ? []
        : [[name, value] as const]
    })
    if (before !== undefined && filled.length === 0) return before
    return {
      key: before?.key ?? key,
      values: {
        ...(before?.values ?? { [section.keyName]: key }),
        ...Object.fromEntries(filled),
      },
    }
  })
  if (
    next.length === lines.length &&
    next.every((line, i) => line === lines[i])
  )
    return undefined
  const left = new Set(next.map(({ key }) => key))
  return {
    lines: next,
    errors: Object.fromEntries(
      Object.entries(errors).filter(([key]) => left.has(key))
    ),
  }
}

/**
 * Puts the answer into the draft as one part of the running transition;
 * `false` — a section it changes takes no lines now, and nothing is written.
 * Asks `keeps` only about a place where the answer differs from the draft.
 */
function apply(
  entry: CatalogEntry,
  host: FormHost,
  { values = {}, tabularSections = {} }: Filled,
  keeps: (place: FillChange) => boolean
): boolean {
  // Рядки першими: шапка без них показала б суму за ціни, яких у них немає.
  const sections = entry.tabularSections.flatMap((section) => {
    const rows = entryOf(tabularSections, section.name)
    const after =
      rows &&
      filledLines(
        section,
        rows,
        host.lines(section.name),
        refusedLines(host.draft(), section.name),
        (rowId, attribute) => keeps({ section: section.name, rowId, attribute })
      )
    return after === undefined ? [] : [{ name: section.name, ...after }]
  })
  if (sections.some(({ name }) => !host.takesLines(name))) return false
  for (const attribute of entry.attributes) {
    const { name } = attribute
    const value = entryOf(values, name)
    if (
      value === undefined ||
      entryOf(host.draft().fields, name)?.error !== undefined ||
      sameInput(attribute, entryOf(host.header(), name), value) ||
      keeps({ attribute: name })
    )
      continue
    const encoded = encodeWrittenValue(attribute, value, name, "attribute")
    host.write({
      field: name,
      value,
      ...("error" in encoded ? { error: encoded.error } : {}),
    })
  }
  for (const { name, lines, errors } of sections)
    host.replace(name, lines, errors)
  return true
}

const isRefusal = (error: unknown): error is FillError =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof error.code === "string"

/**
 * `undefined` — the object declares no `filling`. `opens` — the form of a new
 * record that is to be filled before a person sees it.
 */
export function fillRunner(
  entry: CatalogEntry,
  ports: FillPorts,
  opens: boolean
): FillRunner | undefined {
  if (entry.filling === undefined) return undefined
  if (ports.fill === undefined)
    throw new TypeError(
      `createFormController: "${entry.kind}.${entry.name}" declares filling, and the ports have no fill. ` +
        "The form asks the server for the dependent values of such an object; without them a record would be saved with those values missing. " +
        "Pass fill of the data writer as the port fill. (ui.form-fill-missing)"
    )
  const ask = ports.fill.bind(ports)
  const folder = standardAttribute(entry, "isFolder")
  const watched = new Set(
    (entry.filling.whenChanged ?? []).map(({ section, attribute }) =>
      JSON.stringify([section, attribute])
    )
  )
  const asks = ({ section, attribute }: FillChange) =>
    watched.has(JSON.stringify([section, attribute]))

  let owner: Owner | undefined
  let opening = opens
  /**
   * У порядку останньої зміни. Враховане відповіддю (`answered`) у запит не йде,
   * а лишається до збереження: інакше друга відповідь перезаписала б введене,
   * яке пережило першу.
   */
  let changed = new Map<
    string,
    {
      readonly change: FillChange
      readonly revision: number
      /** Правка людини, з якої пішов запис. */
      readonly by: string | undefined
      readonly answered: boolean
    }
  >()
  /**
   * Значення змінених місць у мить останньої застосованої відповіді, а до неї —
   * бази. Збереження, збій чи `stale` точки відліку не рухають: інакше хук
   * вважав би ціну, яку сам і поставив, введеною людиною.
   */
  let seen = new Map<string, unknown>()
  /** Правку завершено, а запит ще не пішов. */
  let wanted = opens
  /** Людина набирає: відповідь на недописане вже була б про інше. */
  let typing = false
  let attempt:
    { readonly draft: Draft; readonly abort: AbortController } | undefined
  let failure: { readonly error: FillError; readonly draft: Draft } | undefined
  let waits: FormFill["waits"]
  let dropped = false
  let retrying = false
  /** Намір не справдився: людина мусить дізнатись, що нічого не записано. */
  function forgo() {
    if (waits !== undefined) dropped = true
    waits = undefined
  }

  let view = IDLE
  /** Той самий об'єкт, доки нічого не змінилось: за ним контролер пізнає кадр. */
  function look(): FormFill {
    const status =
      attempt !== undefined || (opening && failure === undefined)
        ? "asking"
        : failure !== undefined
          ? "failed"
          : "idle"
    const error = failure?.error
    const again = retrying && status === "asking"
    if (
      view.status !== status ||
      view.opening !== opening ||
      view.waits !== waits ||
      view.dropped !== dropped ||
      view.retrying !== again ||
      view.error !== error
    )
      view = Object.freeze({
        status,
        opening,
        waits,
        dropped,
        retrying: again,
        error,
        retry: status === "failed" ? retry : undefined,
      })
    return view
  }
  function retry(): boolean {
    if (failure === undefined) return false
    owner?.transition(() => {
      failure = undefined
      wanted = true
      retrying = true
    })
    return true
  }

  function drop() {
    const flying = attempt
    attempt = undefined
    flying?.abort.abort()
    return flying !== undefined
  }

  /** Відомі зміни; `undefined` — питати нема про що. */
  function causeOf(host: FormHost): FillCause | undefined {
    if (opening) return { type: "new" }
    const draft = host.draft()
    const known = [...changed.values()]
      .filter(({ answered }) => !answered)
      .map(({ change }) => change)
      .filter(({ section, rowId, attribute }) =>
        section === undefined
          ? entryOf(draft.fields, attribute)?.error === undefined
          : entryOf(
              entryOf(refusedLines(draft, section), rowId!) ?? {},
              attribute
            ) === undefined
      )
    return known.some(asks) ? { type: "change", changed: known } : undefined
  }

  function pump() {
    if (owner === undefined || !owner.active()) return
    const host = owner.host()
    if (!host.shown) {
      // Схований рядок: відповідь про нього показувати вже не можна.
      if (drop()) wanted = true
      forgo()
      return
    }
    if (attempt !== undefined || !wanted || typing || !host.ready()) return
    wanted = false
    if (folder !== undefined && host.header()[folder.name] === true) return
    const cause = causeOf(host)
    if (cause === undefined) return
    const abort = new AbortController()
    const mine = { draft: host.draft(), abort }
    const sent = cause.type === "change" ? cause.changed : []
    attempt = mine
    failure = undefined
    const { key } = host
    const settle = (answer: FillOutcome) => {
      if (attempt === mine)
        owner?.transition(() => settled(mine.draft, sent, answer))
    }
    let answer: Promise<FillOutcome>
    try {
      answer = ask(
        {
          cause,
          ...(key === undefined ? {} : { key }),
          content: contentOf(entry, host),
        },
        { signal: abort.signal }
      )
    } catch (error) {
      answer = Promise.reject(error)
    }
    void answer.then(settle, (error: unknown) =>
      settle({
        status: "refused",
        error: isRefusal(error) ? error : { code: "command.internal" },
      })
    )
  }

  function refuse(error: FillError, draft: Draft) {
    failure = { error, draft }
    forgo()
    // «Зберегти» чи вихід із поля в дорозі вже просили запиту: після відмови
    // питає лише «Повторити» або нова правка.
    wanted = false
  }

  /**
   * Чи може зміна бути причиною для місця: клітинці — зміна у своєму рядку чи в
   * шапці, полю шапки — будь-яка; саме місце собі не причина.
   */
  const isCause = (change: FillChange, place: FillChange) =>
    asks(change) &&
    idOf(change) !== idOf(place) &&
    (place.section === undefined ||
      change.section === undefined ||
      change.rowId === place.rowId)

  /**
   * Людина ввела це пізніше за причину. Наслідок самої цієї правки, який записав
   * код форми, причиною проти неї не є.
   */
  function isLater(place: FillChange): boolean {
    const own = idOf(place)
    const order = [...changed.values()]
    const at = order.findIndex(({ change }) => idOf(change) === own)
    return (
      order[at]?.by === own &&
      !order
        .slice(at + 1)
        .some(({ change, by }) => by !== own && isCause(change, place))
    )
  }

  /**
   * Залишене людині — завершена правка: залежні від неї значення у відповіді
   * пораховано за іншим. Сервер питаємо про неї ще раз, лише коли відповідь
   * мала іншу причину. Зупинка: причина, через яку місце питає знову, сама
   * лишеною не буває, а лишені однією відповіддю одне одному не причини. Тож
   * відповідь закриває причину кожного повтору.
   */
  function keepLater(
    host: FormHost,
    kept: ReadonlySet<string>,
    sent: readonly FillChange[]
  ) {
    const places = [...changed].filter(([id]) => kept.has(id))
    for (const [id, one] of places) {
      const { change } = one
      if (!asks(change) || !sent.some((cause) => isCause(cause, change)))
        continue
      // Відповідь застосовано, тож точка відліку місця — те, що в ньому стоїть.
      const previous = valueAt(host, change)
      seen.set(id, previous)
      changed.set(id, {
        ...one,
        change: { ...change, previous },
        answered: false,
      })
      wanted = true
    }
    host.filled(places.map(([, { change }]) => change))
  }

  function settled(
    asked: Draft,
    sent: readonly FillChange[],
    answer: FillOutcome
  ) {
    attempt = undefined
    const host = owner!.host()
    // Чернетка незмінна: інший об'єкт — інші ревізія, покоління чи база.
    if (answer.status === "stale" || host.draft() !== asked || !host.shown) {
      wanted = true
      return
    }
    if (answer.status === "refused") return refuse(answer.error, asked)
    const kept = new Set<string>()
    const keeps = (place: FillChange) => {
      const later = isLater(place)
      if (later) kept.add(idOf(place))
      return later
    }
    if (opening) {
      opening = false
      host.begin?.(answer)
      // Рядок пішов уперед чужою версією: саме це не мине, тож і питати знову
      // нічого, доки людина не вирішить розбіжність.
    } else if (!apply(entry, host, answer, keeps))
      return refuse({ code: "command.conflict" }, asked)
    // Місце з відмовою кодека в запиті не було: воно ще чекає свого.
    for (const change of sent) {
      const id = idOf(change)
      changed.set(id, { ...changed.get(id)!, answered: true })
    }
    seen = new Map(
      [...seen].filter(([id]) => changed.get(id)?.answered === false)
    )
    keepLater(host, kept, sent)
    // Залишене просить ще одного запиту: «Зберегти» чекає і його.
    if (wanted && causeOf(host) !== undefined) return
    const action = waits
    waits = undefined
    if (action !== undefined) host.perform(action)
  }

  return {
    get view() {
      return look()
    },
    attach(next) {
      owner = next
    },
    typed() {
      typing = true
      retrying = false
      forgo()
    },
    mark(change, revision, before, by) {
      const id = idOf(change)
      if (!seen.has(id)) seen.set(id, before)
      const from = seen.get(id)
      changed.delete(id)
      changed.set(id, {
        change: from === undefined ? change : { ...change, previous: from },
        revision,
        by: by && idOf(by),
        answered: false,
      })
    },
    checkpoint() {
      const before = { changed: new Map(changed), seen: new Map(seen) }
      return () => void ({ changed, seen } = before)
    },
    forgetLine(section, rowId) {
      for (const [id, { change }] of [...changed])
        if (change.section === section && change.rowId === rowId)
          changed.delete(id)
    },
    completed() {
      typing = false
      // Після збою питає нова правка або «Повторити», а не саме «Зберегти».
      if (failure === undefined || failure.draft !== owner?.host().draft())
        wanted = true
    },
    want() {
      wanted = true
    },
    pump,
    keep(action) {
      dropped = false
      if (attempt === undefined) return false
      waits = action
      return true
    },
    saved(sent) {
      for (const [id, { revision }] of [...changed])
        if (revision <= sent) changed.delete(id)
      if (!opening) failure = undefined
    },
    pause() {
      if (drop()) wanted = true
    },
    clear() {
      if (opening) return
      drop()
      changed = new Map()
      seen = new Map()
      wanted = false
      typing = false
      failure = undefined
      waits = undefined
      dropped = false
      retrying = false
    },
    close() {
      opening = false
      drop()
      changed = new Map()
      seen = new Map()
      wanted = false
      failure = undefined
      waits = undefined
      dropped = false
      retrying = false
    },
  }
}
