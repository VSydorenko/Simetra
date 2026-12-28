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
import {
  entryOf,
  type CardWriteError,
  type Draft,
  type DraftLine,
} from "./draft"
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

/** The answer to a {@link FillAsk}, as `fill` of a data writer gives it. */
export type FillAnswer =
  | {
      readonly status: "filled"
      /** An absent name leaves the value, `null` erases it. */
      readonly values?: Line
      /** A named section comes whole: a line that is not there is removed. */
      readonly tabularSections?: Readonly<Record<string, readonly Line[]>>
    }
  /** The rights or the rows changed on the way: the form asks again. */
  | { readonly status: "stale" }
  | { readonly status: "refused"; readonly error: FillError }

/** Why the dependent values did not come. */
export type FillError = CardWriteError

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
  /** The save or the post pressed meanwhile: it leaves with the answer. Show its button at work. */
  readonly waits: "save" | "post" | undefined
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
  ): Promise<FillAnswer>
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
  /** A value was written, by the person or by the form code. */
  mark(change: FillChange, revision: number): void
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
  errors: SectionErrors = {}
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
        )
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

/** Puts the answer into the draft as one part of the running transition. */
function apply(
  entry: CatalogEntry,
  host: FormHost,
  { values = {}, tabularSections = {} }: FillAnswer & { status: "filled" }
) {
  for (const attribute of entry.attributes) {
    const { name } = attribute
    const value = entryOf(values, name)
    if (
      value === undefined ||
      entryOf(host.draft().fields, name)?.error !== undefined ||
      sameInput(attribute, entryOf(host.header(), name), value)
    )
      continue
    const encoded = encodeWrittenValue(attribute, value, name, "attribute")
    host.write({
      field: name,
      value,
      ...("error" in encoded ? { error: encoded.error } : {}),
    })
  }
  for (const section of entry.tabularSections) {
    const rows = entryOf(tabularSections, section.name)
    if (rows === undefined) continue
    const after = filledLines(
      section,
      rows,
      host.lines(section.name),
      refusedLines(host.draft(), section.name)
    )
    if (after !== undefined)
      host.replace(section.name, after.lines, after.errors)
  }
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

  let owner: Owner | undefined
  let opening = opens
  /** У порядку останньої зміни. */
  let changed = new Map<
    string,
    { readonly change: FillChange; readonly revision: number }
  >()
  /** Правку завершено, а запит ще не пішов. */
  let wanted = opens
  /** Людина набирає: відповідь на недописане вже була б про інше. */
  let typing = false
  let attempt:
    { readonly draft: Draft; readonly abort: AbortController } | undefined
  let failure: { readonly error: FillError; readonly draft: Draft } | undefined
  let waits: FormFill["waits"]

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
    if (
      view.status !== status ||
      view.opening !== opening ||
      view.waits !== waits ||
      view.error !== error
    )
      view = Object.freeze({
        status,
        opening,
        waits,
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
      .map(({ change }) => change)
      .filter(({ section, rowId, attribute }) =>
        section === undefined
          ? entryOf(draft.fields, attribute)?.error === undefined
          : entryOf(
              entryOf(refusedLines(draft, section), rowId!) ?? {},
              attribute
            ) === undefined
      )
    return known.some(({ section, attribute }) =>
      watched.has(JSON.stringify([section, attribute]))
    )
      ? { type: "change", changed: known }
      : undefined
  }

  function pump() {
    if (owner === undefined || !owner.active()) return
    const host = owner.host()
    if (!host.shown) {
      // Схований рядок: відповідь про нього показувати вже не можна.
      if (drop()) wanted = true
      waits = undefined
      return
    }
    if (attempt !== undefined || !wanted || typing || !host.ready()) return
    wanted = false
    if (folder !== undefined && host.header()[folder.name] === true) return
    const cause = causeOf(host)
    if (cause === undefined) return
    const abort = new AbortController()
    const mine = { draft: host.draft(), abort }
    attempt = mine
    failure = undefined
    const { key } = host
    const settle = (answer: FillAnswer) => {
      if (attempt === mine) owner?.transition(() => settled(mine.draft, answer))
    }
    let answer: Promise<FillAnswer>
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

  function settled(asked: Draft, answer: FillAnswer) {
    attempt = undefined
    const host = owner!.host()
    // Чернетка незмінна: інший об'єкт — інші ревізія, покоління чи база.
    if (answer.status === "stale" || host.draft() !== asked || !host.shown) {
      wanted = true
      return
    }
    if (answer.status === "refused") {
      failure = { error: answer.error, draft: asked }
      waits = undefined
      return
    }
    if (opening) {
      opening = false
      host.begin?.(answer)
    } else apply(entry, host, answer)
    changed = new Map()
    host.filled()
    const kept = waits
    waits = undefined
    if (kept !== undefined) host.perform(kept)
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
      waits = undefined
    },
    mark(change, revision) {
      const id = idOf(change)
      changed.delete(id)
      changed.set(id, { change, revision })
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
      wanted = false
      typing = false
      failure = undefined
      waits = undefined
    },
    close() {
      opening = false
      drop()
      changed = new Map()
      wanted = false
      failure = undefined
      waits = undefined
    },
  }
}
