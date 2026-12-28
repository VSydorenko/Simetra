import {
  encodeWrittenValue,
  standardAttribute,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type FillChange,
  type CatalogEntrySection,
} from "simetra/model"
import {
  entryOf,
  hasEdits,
  type Draft,
  type DraftLine,
  type DraftSection,
} from "./draft"
import type { FormAnswer, FormChange, FormLineChange } from "./form-controller"
import {
  sameInput,
  type FillPorts,
  type FillRunner,
  type Filled,
} from "./form-fill"
import type { ObjectForm } from "./object-form"

/*
 * Виконавець обробника форми: коли правку завершено, у якому порядку кличуть
 * код застосунку і що він може записати. Чернетки не має: її дає контролер,
 * новий запис чи наявний рядок, тож правила одні для обох.
 */

type Handler = ObjectForm["change"]
type HandlerArgs = Parameters<Handler>[0]
type Edit = HandlerArgs["change"]
type HandlerDraft = HandlerArgs["draft"]
type HandlerLine = ReturnType<HandlerDraft["lines"]>[number]

/** The form code of an object, as a controller takes it. */
export interface FormCodePorts extends FillPorts {
  /**
   * The `change` of the form code of the object. `undefined` as its answer —
   * the code is still loading: the completed edits wait for
   * `handlerReady` of the controller, as they wait for the lines while those
   * are not read or an own write is in flight; a save does not wait. Leave the port
   * out for an object without form code.
   */
  handler?(): ObjectForm["change"] | undefined
  /**
   * The form code threw or returned a promise; called after the transition. It
   * must not throw: its error would replace the result of the call that ran the
   * form code, such as a save that has left.
   */
  onHandlerError?(error: unknown): void
}

/** What the runner needs of the controller that calls it; valid for one call. */
export interface HandlerHost {
  /** `false` — no value may be read now: nothing is completed, nobody is called. */
  readonly shown: boolean
  /**
   * `false` — the lines are not read whole, or are locked until an own write
   * and the read after it are done: a handler would sum a part of them, or its
   * line writes would be lost.
   */
  linesReady(): boolean
  draft(): Draft
  /** The working header values; a field without a key is not read. */
  header(): Readonly<Record<string, unknown>>
  /** The working lines in the shown order. */
  lines(section: string): readonly DraftLine[]
  /** Writes by the same rules as an input of a person. */
  write(change: FormChange): FormAnswer
  /** Remembers what {@link write} may change; the result puts it back. */
  checkpoint(): () => void
}

/** What the fill of the form needs of the controller besides. */
export interface FormHost extends HandlerHost {
  /** The key of the row; none — the record is new. */
  readonly key: string | undefined
  /** The lines are read, and no own write is on its way. */
  ready(): boolean
  /** Whether a write of this record takes the attribute. */
  takes(attribute: CatalogEntryAttribute): boolean
  /** Whether {@link replace} would take the section now. */
  takesLines(section: string): boolean
  /** Puts the lines of a section in the place of the shown ones. */
  replace(
    section: string,
    lines: readonly DraftLine[],
    errors: DraftSection["errors"]
  ): void
  /** What a new record starts from; a row of the server has none. */
  begin?(answer: Filled): void
  /**
   * The answer is in the draft, except the places `kept`: the person entered
   * them later, and the form code takes each as a completed edit.
   */
  filled(kept: readonly FillChange[]): void
  /** Sends what was pressed while the answer was on its way. */
  perform(action: "save" | "post"): void
}

/**
 * The open edits, the queue and the failure of one form. The object outlives
 * the controller that calls it: a new record goes on as an existing row.
 */
export interface HandlerRunner {
  /** The last call of the handler failed. */
  readonly failed: boolean
  /** Takes the changes one by one through `enter`; a change of another place completes the previous one. */
  change(
    host: HandlerHost,
    changes: readonly FormChange[],
    commit: boolean,
    enter: (change: FormChange) => FormAnswer
  ): readonly FormAnswer[]
  /** Completes what is open and runs the queue. */
  complete(host: HandlerHost): void
  /** Runs the queue, once the code and the lines are there. */
  drain(host: HandlerHost): void
  /** The draft stands over a new base: one call instead of everything before it. */
  rebase(host: HandlerHost): void
  /** An attempt wrote every edit up to the revision `sent`. */
  saved(sent: number): void
  /**
   * The values changed under the open edits: what they began with says nothing.
   * The places `kept` are edits the form code sees now.
   */
  filled(host: HandlerHost, kept: readonly FillChange[]): void
  /** The draft is gone. */
  clear(): void
  /** Tells about the failures; call it after the transition. */
  report(): void
}

/** Місце, яке людина правила: поле шапки або клітинка. */
type Place =
  | { readonly field: string }
  | {
      readonly section: string
      readonly rowId: string
      readonly attribute: string
    }

interface OpenEdit {
  readonly place: Place
  /** Значення на початку; `undefined` — невідоме, тож інше за будь-яке. */
  readonly start: unknown
}

const idOf = (place: Place): string =>
  "field" in place
    ? JSON.stringify([place.field])
    : JSON.stringify([place.section, place.rowId, place.attribute])

const placeOf = (change: FormChange): Place | undefined =>
  change.section === undefined
    ? { field: change.field }
    : change.type === "cell"
      ? {
          section: change.section,
          rowId: change.rowId,
          attribute: change.attribute,
        }
      : undefined

const editOf = (place: Place): Edit =>
  "field" in place
    ? { type: "field", field: place.field }
    : { type: "cell", ...place }

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  ((typeof value === "object" && value !== null) ||
    typeof value === "function") &&
  "then" in value &&
  typeof value.then === "function"

/**
 * `undefined` — the ports give no form code and there is nothing to fill: when
 * an edit is completed matters to nobody.
 */
export function handlerRunner(
  entry: CatalogEntry,
  ports: FormCodePorts,
  fill?: FillRunner
): HandlerRunner | undefined {
  if (ports.handler === undefined && fill === undefined) return undefined
  const handler = () => ports.handler?.()
  const object = `${entry.kind}.${entry.name}`
  const folder = standardAttribute(entry, "isFolder")
  const header = byName(entry.attributes)
  const sections = new Map(
    entry.tabularSections.map((section) => [
      section.name,
      { section, attributes: byName(section.attributes) },
    ])
  )

  const open = new Map<string, OpenEdit>()
  let queue: readonly Waiting[] = []
  // Записи обробника після «Перенести мої зміни» чи збереження: людина їх уже
  // погодила або записала, і питати про них сервер не просила. За лишеним
  // після відповіді `fill` теж не питають: код і хук сперечалися б без кінця.
  let silent = false
  let failed = false
  let running = false
  /** Місце правки, про яку зараз кличуть обробник. */
  let about: string | undefined
  let failures: unknown[] = []

  const attributeOf = (place: Place): CatalogEntryAttribute | undefined =>
    "field" in place
      ? header.get(place.field)
      : sections.get(place.section)?.attributes.get(place.attribute)

  /** Значення, яке прийняв кодек; решта — `undefined`, бо число з неї не взяти. */
  const known = (
    attribute: CatalogEntryAttribute,
    value: unknown,
    refused: boolean
  ): unknown =>
    refused ||
    // День без часу — теж значення: час дасть сервер, коли писатиме.
    "error" in encodeWrittenValue(attribute, value, attribute.name, "attribute")
      ? undefined
      : value

  const fieldValue = (host: HandlerHost, attribute: CatalogEntryAttribute) =>
    known(
      attribute,
      entryOf(host.header(), attribute.name),
      entryOf(host.draft().fields, attribute.name)?.error !== undefined
    )
  const cellValue = (
    host: HandlerHost,
    section: string,
    { key, values }: DraftLine,
    attribute: CatalogEntryAttribute
  ) => {
    const { name } = attribute
    const errors = entryOf(host.draft().sections, section)?.errors ?? {}
    return known(
      attribute,
      // Невідоме каталогу — власне поле без значення, порожнє нового рядка —
      // відсутнє.
      Object.hasOwn(values, name) ? values[name] : null,
      entryOf(entryOf(errors, key) ?? {}, name) !== undefined
    )
  }
  function valueAt(host: HandlerHost, place: Place): unknown {
    const attribute = attributeOf(place)
    if (attribute === undefined) return undefined
    if ("field" in place) return fieldValue(host, attribute)
    const line = host
      .lines(place.section)
      .find(({ key }) => key === place.rowId)
    return line && cellValue(host, place.section, line, attribute)
  }
  const same = sameInput

  /** Каже запитові `fill`, що записано, — у порядку, у якому це сталось. */
  function mark(
    host: HandlerHost,
    place: Place,
    before: unknown,
    typed: boolean
  ) {
    if (silent || attributeOf(place) === undefined) return
    // Лише назва місця: перелік іде на сервер, а правка несе й зайве.
    const change =
      "field" in place
        ? { attribute: place.field }
        : {
            section: place.section,
            rowId: place.rowId,
            attribute: place.attribute,
          }
    fill?.mark(change, host.draft().revision, before, typed)
  }
  /** Доданий рядок змінив ті реквізити, які має. */
  function markLine(host: HandlerHost, section: string, rowId: string) {
    const line = host.lines(section).find(({ key }) => key === rowId)
    for (const attribute of sections.get(section)?.attributes.keys() ?? [])
      if ((entryOf(line?.values ?? {}, attribute) ?? null) !== null)
        // Попереднього значення доданий рядок не має, а його значення з'явились
        // разом: жодне не введено пізніше за інше.
        mark(host, { section, rowId, attribute }, undefined, false)
  }

  /** Чи тримає чернетка правку цього місця. */
  const held = (host: HandlerHost, place: Place): boolean => {
    const draft = host.draft()
    return "field" in place
      ? Object.hasOwn(draft.fields, place.field)
      : entryOf(draft.sections, place.section)?.lines.some(
          ({ key }) => key === place.rowId
        ) === true
  }

  /*
   * Залежні значення вже пораховано без правки цього місця чи над іншою базою:
   * повернене старе значення не доводить, що рахувати нічого.
   */
  function forgetStart(id: string, { place }: OpenEdit) {
    open.set(id, { place, start: undefined })
  }

  /** `kept` — відповідь `fill` лишила це людині: у переліку воно на своєму місці. */
  function enqueue(host: HandlerHost, edit: Edit, kept = false) {
    // Власних реквізитів, про які знає код застосунку, група не має.
    if (folder !== undefined && host.header()[folder.name] === true) return
    if (ports.handler === undefined) return
    queue = [
      ...queue,
      { edit, revision: host.draft().revision, saved: false, kept },
    ]
  }

  /** Завершує відкрите, крім місця, у якому людина зараз пише. */
  function finish(host: HandlerHost, except?: string) {
    if (!host.shown) return
    for (const [id, { place, start }] of [...open]) {
      if (id === except) continue
      const value = valueAt(host, place)
      // Не взяв кодек — правку не завершено: набране ще тримає людина, а
      // початок потрібен, коли вона введе прийнятне.
      if (value === undefined && held(host, place)) continue
      open.delete(id)
      if (held(host, place) && !same(attributeOf(place)!, start, value))
        enqueue(host, editOf(place))
    }
  }

  /** Людина ввела це після події, яку зараз обробляють. */
  const isLater = (place: Place): boolean => {
    const id = idOf(place)
    return (
      open.has(id) ||
      queue.some(({ edit }) =>
        edit.type === "field" || edit.type === "cell"
          ? idOf(edit) === id
          : edit.type === "add" &&
            "rowId" in place &&
            edit.section === place.section &&
            edit.rowId === place.rowId
      )
    )
  }

  function write(
    host: HandlerHost,
    place: Place,
    attribute: CatalogEntryAttribute,
    now: unknown,
    value: unknown
  ): FormAnswer {
    if (isLater(place)) return "stale-row"
    if (same(attribute, now, value)) return "ok"
    const encoded = encodeWrittenValue(
      attribute,
      value,
      attribute.name,
      "attribute"
    )
    const entered = {
      value,
      ...("error" in encoded ? { error: encoded.error } : {}),
    }
    const answer = host.write(
      "field" in place
        ? { ...place, ...entered }
        : { type: "cell", ...place, ...entered }
    )
    // Округлене введене — далі введене людиною.
    if (answer === "ok") mark(host, place, now, idOf(place) === about)
    return answer
  }

  const unknownName = (what: string, name: string) =>
    new TypeError(
      `FormDraft: "${object}" has no ${what} "${name}". ` +
        "The form code names only what the metadata of its object declares. " +
        "Take the name from the generated entity type given to defineObjectForm. (ui.form-handler-unknown-name)"
    )

  function draftOf(host: HandlerHost, alive: () => boolean): HandlerDraft {
    const check = () => {
      if (alive()) return
      throw new TypeError(
        `FormDraft: the draft of "${object}" was used after change returned. ` +
          "The draft lives only during the call, so one edit and its dependent values are one change of the form. " +
          "Read and write it before change returns. (ui.form-handler-draft-closed)"
      )
    }
    // Рядки за ключем на весь виклик; запис оновлює лише свій: збирати їх
    // заново на кожне значення великого документа задорого.
    const cache = new Map<string, Map<string, DraftLine>>()
    const linesOf = (section: string) => {
      const found =
        cache.get(section) ??
        new Map(host.lines(section).map((line) => [line.key, line]))
      cache.set(section, found)
      return found
    }
    const lineOf = (
      { section, attributes }: SectionNames,
      id: string
    ): HandlerLine => {
      const standard = [
        section.keyName,
        section.parentName,
        section.lineNumberName,
      ]
      return {
        id,
        get(name) {
          check()
          const line = linesOf(section.name).get(id)
          const attribute = attributes.get(name)
          if (attribute !== undefined)
            return line && cellValue(host, section.name, line, attribute)
          if (standard.includes(name)) return entryOf(line?.values ?? {}, name)
          throw unknownName(`attribute of "${section.name}" named`, name)
        },
        set(name, value) {
          check()
          const attribute = attributes.get(name)
          if (attribute === undefined) {
            if (standard.includes(name)) return "fixed"
            throw unknownName(`attribute of "${section.name}" named`, name)
          }
          const lines = linesOf(section.name)
          const line = lines.get(id)
          const before = host.draft()
          const answer = write(
            host,
            { section: section.name, rowId: id, attribute: name },
            attribute,
            line && cellValue(host, section.name, line, attribute),
            value
          )
          if (host.draft() !== before) {
            const written = host
              .lines(section.name)
              .find(({ key }) => key === id)
            if (written !== undefined) lines.set(id, written)
          }
          return answer
        },
      }
    }
    const standard = [entry.keyName, entry.versionName]
    return {
      get(name) {
        check()
        const attribute = header.get(name)
        if (attribute !== undefined) return fieldValue(host, attribute)
        if (standard.includes(name)) return entryOf(host.header(), name)
        throw unknownName("field", name)
      },
      set(name, value) {
        check()
        const attribute = header.get(name)
        if (attribute !== undefined)
          return write(
            host,
            { field: name },
            attribute,
            fieldValue(host, attribute),
            value
          )
        if (standard.includes(name)) return "fixed"
        throw unknownName("field", name)
      },
      lines(name) {
        check()
        const found = sections.get(name)
        if (found === undefined) throw unknownName("tabular section", name)
        return [...linesOf(name).keys()].map((id) => lineOf(found, id))
      },
    }
  }

  function call(change: Handler, edit: Edit, host: HandlerHost) {
    const restore = host.checkpoint()
    const restoreList = fill?.checkpoint()
    let alive = true
    running = true
    about =
      edit.type === "field" || edit.type === "cell" ? idOf(edit) : undefined
    try {
      const result: unknown = change({
        change: edit,
        draft: draftOf(host, () => alive),
      })
      if (isThenable(result)) {
        // Його відмову вже нікому чекати: про збій каже помилка нижче.
        void Promise.resolve(result).then(undefined, () => {})
        throw new TypeError(
          `The form code of "${object}" returned a promise from change. ` +
            "change is synchronous: the form takes its writes and the edit as one change. " +
            "Remove async and await from change, and compute values that need the server in beforeWrite. (ui.form-handler-async)"
        )
      }
      failed = false
    } catch (error) {
      // Половина залежних значень гірша за жодного: вони не узгоджені між собою.
      restore()
      restoreList?.()
      failed = true
      failures.push(error)
    } finally {
      alive = false
      running = false
      for (const [id, edit] of [...open]) forgetStart(id, edit)
    }
  }

  function drain(host: HandlerHost) {
    if (running || queue.length === 0 || !host.shown || !host.linesReady())
      return
    const change = handler()
    if (change === undefined) return
    for (let next = queue[0]; next !== undefined; next = queue[0]) {
      queue = queue.slice(1)
      const { edit, saved, kept } = next
      silent = saved || kept || edit.type === "rebase"
      try {
        // Код міг спізнитись, а відповідь сервера — вже лягти: те, що він
        // запише поверх неї, сервер мусить побачити.
        if (!silent && edit.type !== "remove" && edit.type !== "order") {
          if (edit.type === "add") markLine(host, edit.section, edit.rowId)
          else if (edit.type === "field" || edit.type === "cell")
            mark(host, edit, valueAt(host, edit), true)
          fill?.want()
        }
        call(change, edit, host)
      } finally {
        silent = false
      }
    }
  }

  /** Зміна складу чи порядку рядків; `undefined` — нічого не змінилось. */
  function lineEvent(
    { type, section }: FormLineChange,
    before: readonly DraftLine[],
    after: readonly DraftLine[]
  ): Edit | undefined {
    if (
      before.length === after.length &&
      before.every(({ key }, i) => key === after[i]!.key)
    )
      return undefined
    if (type === "add") return { type, section, rowId: after.at(-1)!.key }
    if (type === "order") return { type, section }
    const left = new Set(after.map(({ key }) => key))
    const rowId = before.find(({ key }) => !left.has(key))!.key
    return { type: "remove", section, rowId }
  }

  function forgetLine(section: string, rowId: string) {
    const isOf = (at: object) =>
      "rowId" in at &&
      "section" in at &&
      at.section === section &&
      at.rowId === rowId
    for (const [id, { place }] of [...open]) if (isOf(place)) open.delete(id)
    queue = queue.filter(({ edit }) => !isOf(edit))
    fill?.forgetLine(section, rowId)
  }

  return {
    get failed() {
      return failed
    },
    change(host, changes, commit, enter) {
      const answers = changes.map((change) => {
        const place = placeOf(change)
        if (place === undefined) {
          const { section } = change as FormLineChange
          finish(host)
          drain(host)
          const before = host.lines(section)
          const answer = enter(change)
          const edit = lineEvent(
            change as FormLineChange,
            before,
            host.lines(section)
          )
          if (edit === undefined) return answer
          if (edit.type === "remove") forgetLine(section, edit.rowId)
          if (edit.type === "add") markLine(host, section, edit.rowId)
          enqueue(host, edit)
          drain(host)
          fill?.typed()
          fill?.completed()
          return answer
        }
        const id = idOf(place)
        finish(host, id)
        drain(host)
        const start = valueAt(host, place)
        const answer = enter(change)
        if (
          answer === "ok" &&
          !open.has(id) &&
          attributeOf(place) !== undefined
        )
          open.set(id, { place, start })
        if (answer === "ok") {
          mark(host, place, start, true)
          fill?.typed()
        }
        return answer
      })
      if (commit) {
        finish(host)
        drain(host)
        fill?.completed()
      }
      return answers
    },
    complete(host) {
      finish(host)
      drain(host)
      fill?.completed()
    },
    drain,
    rebase(host) {
      for (const [id, edit] of [...open])
        if (held(host, edit.place) && valueAt(host, edit.place) === undefined)
          forgetStart(id, edit)
        else open.delete(id)
      queue = []
      fill?.clear()
      if (hasEdits(host.draft())) enqueue(host, { type: "rebase" })
      drain(host)
    },
    saved(sent) {
      queue = queue.map((one) =>
        one.revision <= sent ? { ...one, saved: true } : one
      )
      fill?.saved(sent)
    },
    filled(host, kept) {
      for (const [id, edit] of [...open]) forgetStart(id, edit)
      for (const { section, rowId, attribute } of kept)
        enqueue(
          host,
          editOf(
            section === undefined
              ? { field: attribute }
              : { section, rowId: rowId!, attribute }
          ),
          true
        )
      drain(host)
    },
    clear() {
      open.clear()
      queue = []
      failed = false
      fill?.clear()
    },
    report() {
      const told = failures
      failures = []
      for (const error of told) ports.onHandlerError?.(error)
    },
  }
}

/** Завершена правка, яку обробник ще не бачив. */
interface Waiting {
  readonly edit: Edit
  readonly revision: number
  /** Її вже записано. */
  readonly saved: boolean
  readonly kept: boolean
}

interface SectionNames {
  readonly section: CatalogEntrySection
  readonly attributes: ReadonlyMap<string, CatalogEntryAttribute>
}

const byName = (attributes: readonly CatalogEntryAttribute[]) =>
  new Map(attributes.map((attribute) => [attribute.name, attribute]))
