import type { MutationResult } from "simetra/data"
import type { CommandError } from "simetra/model"
import type { Line } from "./lines"

/**
 * A refusal of a write: of the server or the transport, or before the
 * transport (`data.journal-full`, a closed runtime, `data.mutation-erased`).
 */
export type CardWriteError = Extract<MutationResult, { ok: false }>["error"]

/** One edited field: its value, the revision of its last edit, the codec refusal of the input. */
export interface DraftField {
  readonly value: unknown
  readonly revision: number
  /** The revision that last made the value another: the same value entered again is an edit, not a change. */
  readonly changed: number
  readonly error?: CommandError
}

/**
 * One line of an edited tabular section, named by its key. A `SectionLine` of
 * a card fits as it is; an entered line is not one, because its values are not
 * frozen server values.
 */
export interface DraftLine {
  readonly key: string
  readonly values: Line
}

/** Lines by section name. */
export type LinesBySection = Readonly<Record<string, readonly DraftLine[]>>

/** When the lines of an edited section last became other ones. */
export interface LineChanges {
  /** Any change: of a value, of the set of lines or of their order. */
  readonly any: number
  /** By line key and attribute; a cell that is not here was not changed. */
  readonly cells: Readonly<Record<string, Readonly<Record<string, number>>>>
}

/**
 * One edited tabular section: a single value of the draft with a single
 * revision. An empty array is an edit too: the user removed every line.
 */
export interface DraftSection {
  /** Every line in the shown order. */
  readonly lines: readonly DraftLine[]
  /** The revision of the last edit of any of its lines or of their order. */
  readonly revision: number
  readonly changed: LineChanges
  /** The codec refusals by line key and attribute; a line without one is absent. */
  readonly errors: Readonly<
    Record<string, Readonly<Record<string, CommandError>>>
  >
  /**
   * The server lines the edit began from: against them the transfer tells
   * whether someone else changed the section. `undefined` — not known: the
   * document was found after a lost answer, or an attempt has replaced them.
   */
  readonly began: readonly DraftLine[] | undefined
}

/** One edit of the lines of a section; a line is named by its key, never by its place. */
export type LineEdit =
  | {
      readonly type: "cell"
      readonly rowId: string
      readonly attribute: string
      readonly value: unknown
      /** The codec refusal of the input, if any. */
      readonly error?: CommandError
    }
  /** A new last line; the caller gives its key. */
  | { readonly type: "add"; readonly line: DraftLine }
  | { readonly type: "remove"; readonly rowId: string }
  /** A new order: a line it does not name stays, after the named ones. */
  | { readonly type: "order"; readonly rowIds: readonly string[] }
  /** The whole section anew, as the answer of the server fills it. */
  | ({ readonly type: "replace" } & Pick<DraftSection, "lines" | "errors">)

/**
 * The base of a draft: a confirmed row version with the row version epoch it
 * belongs to; no epoch — the row has none. A number is comparable only within
 * its epoch, so the two are kept, moved and sent together.
 */
export interface DraftBase {
  readonly version: number
  readonly versionEpoch?: string
}

/** The whole state of a draft: immutable, the only place its edits live. */
export interface Draft {
  readonly fields: Readonly<Record<string, DraftField>>
  /**
   * The edited tabular sections. Apart from {@link fields}: a section may have
   * the name of a field.
   */
  readonly sections: Readonly<Record<string, DraftSection>>
  /** The confirmed version the draft is based on; `undefined` without edits. */
  readonly base: DraftBase | undefined
  /** The revision counter: every edit is a new revision. */
  readonly revision: number
  /** The revision the last attempt was sent with. */
  readonly sent: number
  /**
   * The revision the draft had when the refusal of the last attempt came;
   * `undefined` — none came yet. An edit made before it did not answer it.
   */
  readonly refused: number | undefined
  /** The generation of the draft: an answer to an attempt of an older one is ignored. */
  readonly generation: number
}

/** A transition of a {@link Draft}. */
export type DraftEvent =
  | {
      readonly type: "edit"
      readonly field: string
      readonly value: unknown
      /**
       * The value the user sees: what the edit is made over while the draft
       * does not hold the field yet. `undefined` — not known: the edit is then
       * a change, whatever it enters.
       */
      readonly shown?: unknown
      /** The codec refusal of the input, if any. */
      readonly error?: CommandError
      /** The confirmed row version the user sees: the base of a new draft. */
      readonly base: DraftBase | undefined
    }
  | {
      readonly type: "lines"
      readonly section: string
      readonly edit: LineEdit
      /**
       * The lines the user sees: what the edit is made over while the draft
       * does not hold the section yet; not read once it does.
       */
      readonly lines: readonly DraftLine[]
      /** As in `edit`. */
      readonly base: DraftBase | undefined
    }
  /** Holds a section as edited whatever the server has: the user has to see that they differ. */
  | ({ readonly type: "section"; readonly section: string } & Pick<
      DraftSection,
      "lines" | "errors"
    >)
  /** An attempt leaves with every edit made so far. */
  | { readonly type: "sent" }
  /** The last attempt was refused, and the user can see it from now on. */
  | { readonly type: "refused" }
  /** An attempt succeeded: {@link Draft.generation} and {@link Draft.sent} as they were when it left. */
  | {
      readonly type: "confirmed"
      readonly generation: number
      readonly sent: number
      /** The version the own write left, when known: from its result, not from a row. */
      readonly base: DraftBase | undefined
    }
  /** «Transfer my changes»: the user accepted the shown server row as the new base. */
  | {
      readonly type: "rebase"
      readonly base: DraftBase
      /** The fields nothing can write any more: the user saw their difference. */
      readonly drop?: ReadonlySet<string>
      /**
       * What becomes of the held sections: the server lines the kept one stands
       * over from now on; `undefined` — the user took the server lines, the
       * section is dropped. A section not named stays as it is.
       */
      readonly lines?: Readonly<
        Record<string, readonly DraftLine[] | undefined>
      >
    }
  /** Drops every edit and starts a new generation. */
  | { readonly type: "reset" }

const pairOf = (
  version: number,
  versionEpoch: string | undefined
): DraftBase => ({
  version,
  ...(versionEpoch === undefined ? {} : { versionEpoch }),
})

/** The pair as a whole: without a number an epoch is no base. */
export const draftBase = (
  version: number | undefined,
  versionEpoch: string | undefined
): DraftBase | undefined =>
  version === undefined ? undefined : pairOf(version, versionEpoch)

/** An empty draft of `generation`. */
export const freshDraft = (generation: number): Draft => ({
  fields: {},
  sections: {},
  base: undefined,
  revision: 0,
  sent: 0,
  refused: undefined,
  generation,
})

interface Revised {
  readonly revision: number
}

/** Правки, зроблені після ревізії `revision`: одне правило для полів і ТЧ. */
const editedAfter = <T extends Revised>(
  edits: Readonly<Record<string, T>>,
  revision: number
): Record<string, T> =>
  Object.fromEntries(
    Object.entries(edits).filter(([, edit]) => edit.revision > revision)
  )

/** The draft holds an edit of a field or of a section made after `revision`; by default — any. */
export const hasEdits = (
  { fields, sections }: Pick<Draft, "fields" | "sections">,
  revision = 0
): boolean =>
  [...Object.values(fields), ...Object.values(sections)].some(
    (edit) => edit.revision > revision
  )

/** База є лише в чернетки з правками. */
const withBase = (draft: Draft, base: DraftBase | undefined): Draft => ({
  ...draft,
  base: hasEdits(draft) ? base : undefined,
})

// Лише власне поле: ім'я ТЧ чи реквізиту може збігтися з полем прототипу.
export const entryOf = <T>(map: Readonly<Record<string, T>>, name: string) =>
  Object.hasOwn(map, name) ? map[name] : undefined

const without = <T>(
  map: Readonly<Record<string, T>>,
  name: string
): Record<string, T> =>
  Object.fromEntries(Object.entries(map).filter(([key]) => key !== name))

type LinesOf = Pick<DraftSection, "lines" | "errors">

/** ТЧ після правки; той самий об'єкт, коли правка нічого не міняє. */
function editLines(section: LinesOf, edit: LineEdit): LinesOf {
  const { lines, errors } = section
  const has = (key: string) => lines.some((line) => line.key === key)
  switch (edit.type) {
    case "cell": {
      const { rowId, attribute, value, error } = edit
      // Рядок уже видалено: правка з запізненням його не повертає.
      if (!has(rowId)) return section
      const ofLine = {
        ...without(entryOf(errors, rowId) ?? {}, attribute),
        ...(error === undefined ? {} : { [attribute]: error }),
      }
      const others = without(errors, rowId)
      return {
        lines: lines.map((line) =>
          line.key === rowId
            ? { key: rowId, values: { ...line.values, [attribute]: value } }
            : line
        ),
        errors:
          Object.keys(ofLine).length === 0
            ? others
            : { ...others, [rowId]: ofLine },
      }
    }
    case "add": {
      const { key, values } = edit.line
      // Повтор того самого додавання не сміє стерти вже введене в рядок.
      if (has(key)) return section
      return { lines: [...lines, { key, values: { ...values } }], errors }
    }
    case "remove": {
      const { rowId } = edit
      if (!has(rowId)) return section
      return {
        lines: lines.filter((line) => line.key !== rowId),
        errors: without(errors, rowId),
      }
    }
    case "replace":
      return { lines: edit.lines, errors: edit.errors }
    case "order": {
      const place = new Map<string, number>()
      for (const rowId of edit.rowIds)
        if (!place.has(rowId)) place.set(rowId, place.size)
      // Сортування, а не збирання за списком: рядка воно не загубить, хоч що
      // названо, а неназвані лишає після названих у їхньому порядку.
      const placeOf = ({ key }: DraftLine) => place.get(key) ?? place.size
      const ordered = [...lines].sort((a, b) => placeOf(a) - placeOf(b))
      return ordered.every((line, i) => line === lines[i])
        ? section
        : { lines: ordered, errors }
    }
  }
}

interface Entered {
  readonly value: unknown
  readonly error?: CommandError | undefined
}

/** Одне значення й один вирок кодека. */
// Тотожність, а не рівність за типом реквізиту: `fill` відсіює рівне ще до
// чернетки, а незачеплені клітинки лишає тими самими.
const sameEntry = (a: Entered, b: Entered): boolean =>
  Object.is(a.value, b.value) &&
  (a.error === undefined) === (b.error === undefined)

/**
 * The changes after the lines `before` became `after`. A line that left takes
 * its cells along; a new one has none, because no refusal is about it.
 */
function changedLines(
  before: LinesOf,
  after: LinesOf,
  { any, cells }: LineChanges,
  revision: number
): LineChanges {
  const were = new Map(before.lines.map((line) => [line.key, line]))
  let changed =
    before.lines.length !== after.lines.length ||
    after.lines.some(({ key }, i) => key !== before.lines[i]!.key)
  const next = after.lines.flatMap((line) => {
    const { key, values } = line
    const was = were.get(key)
    const kept = entryOf(cells, key)
    if (was === undefined) return []
    const errors = entryOf(after.errors, key)
    const hadErrors = entryOf(before.errors, key)
    const names =
      was === line && errors === hadErrors
        ? []
        : [
            ...new Set(
              [values, was.values, errors ?? {}, hadErrors ?? {}].flatMap(
                Object.keys
              )
            ),
          ].filter((name) => {
            const cellOf = (from: Line, refused: typeof errors) => ({
              // Рядок без ключа реквізиту порожній, а `undefined` у ньому —
              // значення, якого каталог не знає.
              value: Object.hasOwn(from, name) ? from[name] : null,
              error: entryOf(refused ?? {}, name),
            })
            return !sameEntry(
              cellOf(values, errors),
              cellOf(was.values, hadErrors)
            )
          })
    if (names.length === 0) return kept === undefined ? [] : [[key, kept]]
    changed = true
    return [
      [
        key,
        {
          ...kept,
          ...Object.fromEntries(names.map((name) => [name, revision])),
        },
      ],
    ]
  })
  return {
    any: changed ? revision : any,
    cells: Object.fromEntries(next) as LineChanges["cells"],
  }
}

/** The draft after `event`; the same object when the event changes nothing. */
export function reduceDraft(draft: Draft, event: DraftEvent): Draft {
  switch (event.type) {
    case "edit": {
      const revision = draft.revision + 1
      const { field, value, error } = event
      const before = entryOf(draft.fields, field) ?? {
        value: event.shown,
        changed: 0,
      }
      return {
        ...draft,
        // База — версія, яку користувач бачив на початку чернетки (#227).
        base: draft.base ?? event.base,
        revision,
        fields: {
          ...draft.fields,
          [field]: {
            value,
            revision,
            changed: sameEntry(before, { value, error })
              ? before.changed
              : revision,
            ...(error === undefined ? {} : { error }),
          },
        },
      }
    }
    case "lines": {
      const held = entryOf(draft.sections, event.section)
      // Показані рядки — основа лише першої правки: далі ТЧ живе в чернетці, і
      // рядки старішого стану затерли б уведене.
      const before: LinesOf = held ?? { lines: event.lines, errors: {} }
      const after = editLines(before, event.edit)
      if (after === before) return draft
      const revision = draft.revision + 1
      return {
        ...draft,
        base: draft.base ?? event.base,
        revision,
        sections: {
          ...draft.sections,
          [event.section]: {
            ...after,
            revision,
            changed: changedLines(
              before,
              after,
              held?.changed ?? { any: 0, cells: {} },
              revision
            ),
            began: held === undefined ? event.lines : held.began,
          },
        },
      }
    }
    case "section": {
      const revision = draft.revision + 1
      const { section, lines, errors } = event
      return {
        ...draft,
        revision,
        sections: {
          ...draft.sections,
          [section]: {
            lines,
            errors,
            revision,
            changed: { any: revision, cells: {} },
            began: undefined,
          },
        },
      }
    }
    case "sent":
      return { ...draft, sent: draft.revision, refused: undefined }
    case "refused":
      return { ...draft, refused: draft.revision }
    case "confirmed": {
      if (event.generation !== draft.generation) return draft
      // Успіх ревізії A: усе, змінене після A, лишається над новою базою.
      return withBase(
        {
          ...draft,
          fields: editedAfter(draft.fields, event.sent),
          // Рядки, з яких почалась правка, замінив власний запис.
          sections: Object.fromEntries(
            Object.entries(editedAfter(draft.sections, event.sent)).map(
              ([name, section]) => [name, { ...section, began: undefined }]
            )
          ),
        },
        event.base ?? draft.base
      )
    }
    case "rebase": {
      const { base, drop, lines = {} } = event
      const fields = Object.fromEntries(
        Object.entries(draft.fields).filter(
          ([name]) => drop?.has(name) !== true
        )
      )
      const sections = Object.fromEntries(
        Object.entries(draft.sections).flatMap(([name, section]) => {
          if (!Object.hasOwn(lines, name)) return [[name, section]]
          const began = lines[name]
          return began === undefined ? [] : [[name, { ...section, began }]]
        })
      )
      return withBase({ ...draft, fields, sections }, base)
    }
    case "reset":
      return freshDraft(draft.generation + 1)
  }
}

/** The header values an attempt sends: every edited field. */
export function draftValues(draft: Draft): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(draft.fields).map(([name, field]) => [name, field.value])
  )
}
