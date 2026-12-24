import fc from "fast-check"
import type { Values } from "../types"
import {
  FIELDS,
  LINE_FIELDS,
  LINE_VALUES,
  VALUES,
  type Field,
  type LineField,
} from "./journal-oracle-keys"
import type { Stimulus, SubStimulus } from "./journal-oracle-tags"

/*
 * Кроки моделі журналу (спека #810 §5.8 «Кроки моделі журналу», §5.14):
 * генератор кроків і спрямовані сценарії кожного В і А (як
 * `QUEUE_SCENARIOS`). Предикати кроків — `journal-oracle-tags.ts`, судження
 * кроків — `journal-oracle-judged.ts`.
 */

/** How the model's server answers a held `run`. */
export type AnswerHow =
  | "ok"
  /** `ok`, and a hook of the server wrote `notes` of the same row after the own phase. */
  | "hook"
  /**
   * `command.unavailable` the server answers from a rolled-back transaction
   * (`not_applied`): the state `failed` with `retry`.
   */
  | "failed"
  /** A foreign write of the run's fields first: the fake's CAS refuses. */
  | "conflict"
  /** No answer before the commit (`unknown`): nothing written. */
  | "unavailable"
  /** The fake commits, then no answer (`unknown`): written. */
  | "committed"
  /**
   * The fake commits, then the answer fails to build: `command.internal`
   * with `applied`, delivered — written, the state `unknown`.
   */
  | "applied"
  /** The kernel hash turns foreign, `command.stale-client`. */
  | "stale"

/** An action of the model as a caller. */
export type Act = "retry" | "cancel" | "dismiss" | "overwrite"

/**
 * What base a caller gives: `shown` — the value the field shows (its unsaved
 * edit, else the row), as an edit session does; `row` — the confirmed value
 * under such an edit (another writer: В18); `seen` — the value at the last
 * `look`; `value` — the value itself (a revert); `same` — the confirmed value
 * as both the value and the base.
 */
export type BaseMode = "shown" | "row" | "seen" | "value" | "same"

export type Step =
  | {
      t: "field"
      k: number
      field: Field
      value: unknown
      base: BaseMode
    }
  /** `row` — the field whose base is the confirmed value under its edit (`BaseMode`); the others go `shown`. */
  | { t: "fields"; k: number; values: Values; row?: Field }
  | { t: "command"; k: number; values: Values; version: "shown" | "first" }
  /** A line delta of one field, or of `comment` too. */
  | {
      t: "line"
      line: number
      field: LineField
      value: unknown
      comment?: unknown
    }
  /** `markDeletion` of the key (`journal-oracle-mark.ts`): a call without field cells. */
  | { t: "mark"; k: number; mark: boolean }
  /** The last call refused `data.journal-full`, again with its value and base. */
  | { t: "repeat" }
  | { t: "answer"; pick: number; how: AnswerHow }
  | { t: "foreign"; k: number; field: Field; value: unknown }
  | { t: "foreignLine"; line: number; field: LineField; value: unknown }
  | { t: "look"; k: number }
  | { t: "refresh" }
  | { t: "holdReads"; on: boolean }
  /** Mounts or releases a card of K3: the key gets a row and an owner. */
  | { t: "mount"; on: boolean }
  | { t: "tick" }
  /**
   * An action on the call `back` places from the newest, taken from its
   * newest (`now`) or oldest (`old`) snapshot that offers it.
   */
  | {
      t: "act"
      back: number
      act: Act
      from: "now" | "old"
      source: "status" | "row"
    }
  /** Every run `ok`, reads delivered, refusals dropped: a clean journal. */
  | { t: "drain" }
  | { t: "purge"; k: number }
  | { t: "remove"; k: number }

// ── Генератор ──

const anyField = fc.constantFrom<Field>(...FIELDS)
const valueOf = (field: Field) => fc.constantFrom(...VALUES[field])
const anyKey = fc.nat(2)
// Третє `ok` стало `applied` на місці: та сама кількість варіантів, тож
// закріплене насіння дає ті самі кроки.
const anyHow = fc.constantFrom<AnswerHow>(
  "ok",
  "ok",
  "applied",
  "failed",
  "conflict",
  "conflict",
  "unavailable",
  "committed"
)

const fieldStep: fc.Arbitrary<Step> = fc
  .tuple(
    anyKey,
    anyField,
    fc.constantFrom<BaseMode>("shown", "shown", "row", "seen", "value", "same")
  )
  .chain(([k, field, base]) =>
    valueOf(field).map((value): Step => ({ t: "field", k, field, value, base }))
  )

const lineStep: fc.Arbitrary<Step> = fc
  .tuple(fc.nat(1), fc.constantFrom<LineField>(...LINE_FIELDS))
  .chain(([line, field]) =>
    fc
      .constantFrom(...LINE_VALUES[field])
      .map((value): Step => ({ t: "line", line, field, value }))
  )

/** The steps of a run before its tail: none erases a key or marks the object stale. */
export const JOURNAL_ENTRIES: fc.WeightedArbitrary<Step>[] = [
  { weight: 10, arbitrary: fieldStep },
  {
    weight: 2,
    arbitrary: fc
      .tuple(
        anyKey,
        valueOf("title"),
        valueOf("notes"),
        fc.constantFrom<Field | undefined>(
          undefined,
          undefined,
          "title",
          "notes"
        )
      )
      .map(([k, title, notes, row]): Step => ({
        t: "fields",
        k,
        values: { title, notes },
        ...(row === undefined ? {} : { row }),
      })),
  },
  {
    weight: 2,
    arbitrary: fc
      .tuple(
        anyKey,
        anyField,
        fc.constantFrom<"shown" | "first">("shown", "first")
      )
      .chain(([k, field, version]) =>
        valueOf(field).map((value): Step => ({
          t: "command",
          k,
          values: { [field]: value },
          version,
        }))
      ),
  },
  { weight: 3, arbitrary: lineStep },
  { weight: 1, arbitrary: fc.constant<Step>({ t: "repeat" }) },
  {
    weight: 12,
    arbitrary: fc
      .tuple(fc.nat(3), anyHow)
      .map(([pick, how]): Step => ({ t: "answer", pick, how })),
  },
  {
    weight: 3,
    arbitrary: fc
      .tuple(anyKey, anyField)
      .chain(([k, field]) =>
        valueOf(field).map((value): Step => ({ t: "foreign", k, field, value }))
      ),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.nat(1), fc.constantFrom<LineField>(...LINE_FIELDS))
      .chain(([line, field]) =>
        fc
          .constantFrom(...LINE_VALUES[field])
          .map((value): Step => ({ t: "foreignLine", line, field, value }))
      ),
  },
  { weight: 2, arbitrary: anyKey.map((k): Step => ({ t: "look", k })) },
  { weight: 2, arbitrary: fc.constant<Step>({ t: "refresh" }) },
  {
    weight: 2,
    arbitrary: fc.boolean().map((on): Step => ({ t: "holdReads", on })),
  },
  {
    weight: 1,
    arbitrary: fc.boolean().map((on): Step => ({ t: "mount", on })),
  },
  { weight: 2, arbitrary: fc.constant<Step>({ t: "tick" }) },
  {
    weight: 8,
    arbitrary: fc
      .tuple(
        fc.nat(3),
        fc.constantFrom<Act>("retry", "cancel", "dismiss", "overwrite"),
        fc.constantFrom<"now" | "old">("now", "now", "old"),
        fc.constantFrom<"status" | "row">("status", "row")
      )
      .map(([back, act, from, source]): Step => ({
        t: "act",
        back,
        act,
        from,
        source,
      })),
  },
  { weight: 1, arbitrary: fc.constant<Step>({ t: "drain" }) },
]

export const JOURNAL_STEP: fc.Arbitrary<Step> = fc.oneof(...JOURNAL_ENTRIES)

// ── Спрямовані сценарії: кожен В і А (як `QUEUE_SCENARIOS`) ──

const drain: Step = { t: "drain" }
const f = (
  field: Field,
  value: unknown,
  base: BaseMode = "shown",
  k = 0
): Step => ({ t: "field", k, field, value, base })
const ans = (how: AnswerHow, pick = 0): Step => ({ t: "answer", pick, how })
const act = (
  what: Act,
  back = 0,
  from: "now" | "old" = "now",
  source: "status" | "row" = "status"
): Step => ({ t: "act", back, act: what, from, source })
const tick: Step = { t: "tick" }
/** A clean journal and a known title of K1: `a`. */
const reset: Step[] = [drain, f("title", "a"), ans("ok"), drain]
/** A refused edit on a free key, then a newer one. */
const overFree = (from: readonly Step[]): Step[] => [
  ...from,
  f("title", "b"),
  ans("failed"),
  tick,
  f("title", "c"),
]

/**
 * The directed scenarios that leave the key and the object usable. The
 * generator draws from this list, so a new entry shifts the pinned seed: a
 * scenario of one test stays in that test.
 */
export const SCENARIOS: Readonly<Record<string, readonly Step[]>> = {
  // В1, В2 (шлях — прапорець `beforeWrite` прогону).
  failed: [drain, f("title", "b"), ans("failed")],
  // В3: база, яку викликач бачив до чужого запису.
  preCheck: [
    drain,
    { t: "look", k: 0 },
    { t: "foreign", k: 0, field: "title", value: "c" },
    { t: "refresh" },
    f("title", "b", "seen"),
  ],
  // В4.
  cas: [drain, f("title", "b"), ans("conflict")],
  // В5.
  unknown: [drain, f("title", "b"), ans("unavailable")],
  // В6.
  overFree: overFree([drain]),
  // В7: ключ тримає перечитування підтвердження цієї відмови.
  overReread: [
    drain,
    { t: "holdReads", on: true },
    f("title", "b"),
    ans("conflict"),
    f("title", "c"),
    { t: "holdReads", on: false },
    ans("ok"),
  ],
  // В7: ключ тримає мутація в польоті.
  overInflight: [
    drain,
    f("title", "b"),
    ans("failed"),
    tick,
    f("notes", "y"),
    f("title", "c"),
    ans("ok"),
    ans("ok"),
  ],
  // В8.
  retry: [drain, f("title", "b"), ans("failed"), act("retry"), ans("ok")],
  // В9.
  cancel: [drain, f("title", "b"), ans("failed"), act("cancel")],
  // В10.
  dismiss: [drain, f("title", "b"), ans("unavailable"), act("dismiss")],
  // В11.
  overwrite: [
    drain,
    f("title", "b"),
    ans("conflict"),
    act("overwrite"),
    ans("ok"),
  ],
  // В12: інша спроба.
  staleAttempt: [
    drain,
    f("title", "b"),
    ans("failed"),
    act("retry"),
    ans("failed"),
    act("retry", 0, "old"),
  ],
  // В12: змінений `server`.
  staleServer: [
    drain,
    f("title", "b"),
    ans("conflict"),
    { t: "foreign", k: 0, field: "title", value: "c" },
    { t: "refresh" },
    act("overwrite", 0, "old"),
    act("cancel", 1, "old"),
  ],
  // В12: відмову замінила новіша правка поля.
  staleReplaced: [
    drain,
    f("title", "b"),
    ans("conflict"),
    tick,
    f("title", "c"),
    act("overwrite", 1, "old"),
  ],
  // В12: `overwrite`, поки летить `retry` старшої мутації з кількома полями
  // (команда без бази: її `retry` не звіряє клітинок і летить).
  overwriteInflight: [
    drain,
    {
      t: "command",
      k: 0,
      values: { title: "b", notes: "y" },
      version: "shown",
    },
    ans("failed"),
    tick,
    f("title", "c"),
    ans("conflict"),
    tick,
    act("retry", 1),
    act("overwrite", 0),
    ans("ok"),
    ans("ok"),
  ],
  // В13.
  journalFull: [
    drain,
    f("title", "b"),
    f("notes", "y"),
    { t: "command", k: 1, values: { title: "c" }, version: "shown" },
    f("notes", "x", "shown", 2),
    ans("ok"),
    { t: "repeat" },
  ],
  // В14.
  fullOver: [
    drain,
    f("title", "b"),
    ans("failed"),
    tick,
    f("notes", "y"),
    { t: "command", k: 1, values: { title: "c" }, version: "shown" },
    f("title", "c"),
  ],
  // В14: `overwrite` за повного журналу (відмова K1 і дві живі мутації
  // інших ключів).
  fullOverwrite: [
    drain,
    f("title", "b"),
    ans("conflict"),
    tick,
    { t: "command", k: 1, values: { title: "c" }, version: "shown" },
    { t: "command", k: 2, values: { title: "c" }, version: "shown" },
    act("overwrite", 2),
  ],
  // В16.
  manyFields: [
    drain,
    { t: "fields", k: 0, values: { title: "b", notes: "y" } },
    ans("failed"),
    tick,
    f("title", "c"),
  ],
  // В17.
  overUnknown: [
    drain,
    f("title", "b"),
    ans("unavailable"),
    tick,
    f("title", "c"),
  ],
  // В18: база ≠ значенню попередника в польоті; `cancel` попередника. Його
  // покрито частково, тож відмовлений він лишається в журналі.
  baseCancel: [
    ...reset,
    { t: "holdReads", on: true },
    { t: "fields", k: 0, values: { title: "b", notes: "y" } },
    f("title", "c", "row"),
    ans("failed"),
    act("cancel", 1),
    { t: "holdReads", on: false },
    ans("ok"),
  ],
  // В18: попередник `unknown`, його знімає новіший запис чи `dismiss`.
  // Перечитування підтвердження утримане: наступник чекає в черзі, поки
  // попередника `unknown` знімають записом поля чи `dismiss`.
  baseUnknown: [
    drain,
    { t: "holdReads", on: true },
    f("title", "b"),
    f("title", "c", "row"),
    ans("unavailable"),
    f("title", "a"),
    act("dismiss", 2),
    { t: "holdReads", on: false },
    ans("ok"),
  ],
  // В19.
  equalBase: [
    drain,
    f("title", "b"),
    f("title", null, "same"),
    ans("ok"),
    ans("ok"),
  ],
  // В20: `cancel` у `conflict` без `server` (ключ без власника: рядка немає).
  noServer: [
    drain,
    { t: "mount", on: false },
    f("title", "b", "shown", 2),
    ans("conflict"),
    act("cancel"),
  ],
  // В20: знімок без `server`, а тепер рядок його показує.
  serverAppears: [
    drain,
    { t: "mount", on: false },
    f("title", "b", "shown", 2),
    ans("conflict"),
    { t: "mount", on: true },
    act("cancel", 0, "old"),
    { t: "mount", on: false },
  ],
  // В21: попередника покрито частково, тож відмовлений він лишається.
  lineBase: [
    drain,
    { t: "line", line: 0, field: "qty", value: 3, comment: "z" },
    { t: "holdReads", on: true },
    { t: "line", line: 0, field: "qty", value: 2 },
    ans("failed"),
    act("cancel", 1),
    { t: "holdReads", on: false },
    ans("ok"),
  ],
  // В22.
  settlesAfter: [drain, f("title", "b"), f("title", "c"), ans("failed")],
  // В23.
  noBaseNewer: [
    drain,
    f("title", "b"),
    ans("conflict"),
    tick,
    { t: "command", k: 0, values: { title: "c" }, version: "shown" },
    ans("failed"),
    act("overwrite", 1, "old"),
  ],
  // А1: чужий запис того самого значення, що несе P.
  ownAgainst: [
    ...reset,
    f("title", "b"),
    { t: "command", k: 0, values: { title: "c" }, version: "shown" },
    { t: "foreign", k: 0, field: "title", value: "b" },
    ans("ok"),
    tick,
    ans("ok"),
  ],
}

const command = (
  values: Values,
  version: "shown" | "first" = "shown"
): Step => ({ t: "command", k: 0, values, version })
const mark = (on: boolean): Step => ({ t: "mark", k: 0, mark: on })
const foreign = (field: Field, value: unknown): Step => ({
  t: "foreign",
  k: 0,
  field,
  value,
})

/**
 * Послідовності передачі бази й версії черги (спека #810 §5.8, після таблиці
 * кроків): кожна — ще й спрямований сценарій з літеральним наслідком
 * (`journal-oracle-queue.test.ts`). Початок — заголовок `a` без журналу.
 */
export const QUEUE_SEQUENCES = {
  handed: [
    ...reset,
    f("title", "b"),
    f("title", "c"),
    ans("failed"),
    ans("ok"),
  ],
  handedFree: [...overFree(reset), ans("ok")],
  // Чужий запис відмовленого значення на головному шляху лишається цілим.
  handedForeign: [
    ...reset,
    f("title", "b"),
    f("title", "c"),
    foreign("title", "b"),
    ans("failed"),
    ans("ok"),
  ],
  // Команда позначки не покриває: відмова лишається, і є що повторити.
  retryOlder: [
    ...reset,
    mark(true),
    command({ title: "c" }),
    ans("failed"),
    act("retry", 1),
    ans("ok"),
    ans("ok"),
  ],
  twoRefusals: [
    ...reset,
    { t: "fields", k: 0, values: { title: "b", notes: "y" } },
    f("title", "b", "row"),
    ans("failed"),
    ans("failed"),
    tick,
    { t: "fields", k: 0, values: { title: "c", notes: "z" } },
    ans("ok"),
  ],
  // Прапорець: найближча правка має іншу базу, ніж відмовлене значення, а
  // дальша — саме його. Через найближчу не перестрибують: базу не передано.
  toggle: [
    ...reset,
    f("title", "b"),
    f("title", "b", "row"),
    f("title", "a"),
    ans("failed"),
    ans("ok"),
    ans("ok"),
  ],
  neighbour: [
    ...reset,
    f("title", "b"),
    command({ title: "b" }),
    f("title", "c"),
    ans("failed"),
    ans("failed"),
    ans("ok"),
  ],
  partly: [
    ...reset,
    { t: "fields", k: 0, values: { title: "b", notes: "y" } },
    f("title", "c"),
    ans("failed"),
    ans("ok"),
  ],
  unknownHead: [
    ...reset,
    f("title", "b"),
    f("title", "c"),
    ans("unavailable"),
    ans("ok"),
  ],
  // Відповідь після `COMMIT` не зібралась: правку записано, база лишається.
  appliedHead: [
    ...reset,
    f("title", "b"),
    f("title", "c"),
    ans("applied"),
    ans("ok"),
  ],
  // Збіглась база лише одного з двох полів: не передають жодної.
  oneBaseOff: [
    ...reset,
    { t: "fields", k: 0, values: { title: "b", notes: "y" } },
    { t: "fields", k: 0, values: { title: "c", notes: "z" }, row: "notes" },
    ans("failed"),
    ans("ok"),
  ],
  // Ширша правка бере базу лише відмовленого поля, решту лишає.
  handedWide: [
    ...reset,
    f("title", "b"),
    { t: "fields", k: 0, values: { title: "c", notes: "y" } },
    ans("failed"),
    ans("ok"),
  ],
  hook: [...reset, f("title", "b"), mark(true), ans("hook"), ans("ok")],
  sameName: [
    ...reset,
    f("title", "b"),
    { t: "line", line: 0, field: "title", value: "c" },
    f("title", "c"),
    ans("failed"),
    ans("ok"),
    ans("ok"),
  ],
  staleOverOk: [
    ...reset,
    f("title", "b"),
    f("title", "c", "row"),
    ans("ok"),
    ans("ok"),
  ],
  // Черга рухає версію лише позначки; `update` без бази йде від версії викликача.
  unmoved: [
    ...reset,
    f("title", "b"),
    command({ notes: "y" }),
    ans("ok"),
    ans("ok"),
  ],
  moved: [...reset, f("title", "b"), mark(true), ans("ok"), ans("ok")],
  chained: [
    ...reset,
    f("title", "b"),
    mark(true),
    mark(false),
    ans("ok"),
    ans("ok"),
    ans("ok"),
  ],
  // В21: дельта з базою, старою за дельтою того самого поля в польоті.
  lineStale: [
    ...reset,
    { t: "line", line: 0, field: "qty", value: 3 },
    { t: "line", line: 0, field: "qty", value: 2 },
    ans("ok"),
    ans("ok"),
  ],
  // Прийняті обмеження 1–3 (`client-write.md` «Відомі обмеження»).
  committedHead: [
    ...reset,
    f("title", "b"),
    mark(true),
    ans("committed"),
    ans("ok"),
  ],
  foreignBefore: [
    ...reset,
    f("title", "b"),
    mark(true),
    foreign("notes", "z"),
    ans("ok"),
    ans("ok"),
    ans("ok"),
  ],
  foreignAfter: [
    ...reset,
    f("title", "b"),
    mark(true),
    ans("ok"),
    foreign("notes", "z"),
    ans("ok"),
  ],
} as const satisfies Readonly<Record<string, readonly Step[]>>

/**
 * Кілька швидких правок одного поля від показаного, з командою між ними чи
 * без, і відмова голови: рівні значення через одну правку випадкові кроки
 * майже не ставлять.
 */
const quickEdits: fc.Arbitrary<Step[]> = fc
  .tuple(
    fc.array(
      fc.oneof(
        {
          weight: 4,
          arbitrary: fc.constantFrom("a", "b").map((v) => f("title", v)),
        },
        {
          weight: 1,
          arbitrary: fc
            .constantFrom("b", "c")
            .map((title) => command({ title })),
        }
      ),
      { minLength: 3, maxLength: 3 }
    ),
    fc.array(fc.constantFrom<AnswerHow>("ok", "ok", "failed"), {
      minLength: 2,
      maxLength: 2,
    })
  )
  .map(([edits, rest]) => [
    ...reset,
    ...edits,
    ans("failed"),
    ...rest.map((how) => ans(how)),
  ])

/**
 * The steps each directed scenario gives on its own (over both paths), each
 * judged: the generator mixes them into random steps.
 */
export const SCENARIO_STIMULI: Readonly<
  Record<string, readonly (Stimulus | SubStimulus)[]>
> = {
  failed: ["В1", "В2"],
  preCheck: ["В3"],
  cas: ["В4"],
  unknown: ["В5"],
  overFree: ["В6"],
  overReread: ["В7", "В7.reread"],
  overInflight: ["В7", "В7.inflight"],
  retry: ["В8"],
  cancel: ["В9"],
  dismiss: ["В10"],
  overwrite: ["В11"],
  staleAttempt: ["В12", "В12.attempt"],
  staleServer: ["В12", "В12.server"],
  staleReplaced: ["В12", "В12.replaced"],
  overwriteInflight: ["В12", "В12.inflight"],
  journalFull: ["В13"],
  fullOver: ["В14", "В14.write"],
  fullOverwrite: ["В14", "В14.overwrite"],
  manyFields: ["В16"],
  overUnknown: ["В17"],
  baseCancel: ["В18", "В18.cancel"],
  baseUnknown: ["В18", "В18.unknown"],
  equalBase: ["В19"],
  noServer: ["В20", "В20.none"],
  serverAppears: ["В20", "В20.now"],
  lineBase: ["В21", "В21.cancel"],
  settlesAfter: ["В22", "В22.base"],
  noBaseNewer: ["В23"],
  ownAgainst: ["А1"],
  purge: ["В15", "В15.purge"],
  removed: ["В15", "В15.removed"],
  purgeTwo: ["А2"],
  staleClient: ["А3"],
}

/** The scenarios that erase a key or mark the object stale: only as a tail. */
export const TAIL_SCENARIOS: Readonly<Record<string, readonly Step[]>> = {
  // В15.
  purge: [drain, f("title", "b"), ans("failed"), { t: "purge", k: 0 }],
  removed: [drain, f("title", "b"), ans("failed"), { t: "remove", k: 0 }],
  // А2.
  purgeTwo: [
    drain,
    { t: "command", k: 0, values: { title: "b" }, version: "shown" },
    ans("failed"),
    tick,
    { t: "command", k: 0, values: { notes: "y" }, version: "shown" },
    ans("failed"),
    { t: "purge", k: 0 },
    { t: "command", k: 0, values: { title: "c" }, version: "shown" },
  ],
  // А3.
  staleClient: [drain, f("title", "b"), ans("stale")],
}

export const SCENARIO_STEPS: fc.Arbitrary<Step[]> = fc.constantFrom(
  ...Object.values(SCENARIOS).map((s) => [...s])
)

/** A tail: a poisoning scenario, or random steps that may erase or mark stale. */
export const TAIL: fc.Arbitrary<Step[]> = fc.oneof(
  fc.constantFrom(...Object.values(TAIL_SCENARIOS).map((s) => [...s])),
  fc.array(
    fc.oneof(
      { weight: 4, arbitrary: JOURNAL_STEP },
      {
        weight: 1,
        arbitrary: fc
          .tuple(anyKey, fc.boolean())
          .map(([k, purge]): Step =>
            purge ? { t: "purge", k } : { t: "remove", k }
          ),
      },
      {
        weight: 1,
        arbitrary: fc
          .nat(3)
          .map((pick): Step => ({ t: "answer", pick, how: "stale" })),
      }
    ),
    { maxLength: 8 }
  )
)

/** The steps of one run: random steps and directed scenarios, then a tail. */
export const JOURNAL_STEPS: fc.Arbitrary<Step[]> = fc
  .tuple(
    fc.array(
      fc.oneof(
        { weight: 12, arbitrary: JOURNAL_STEP.map((s): Step[] => [s]) },
        { weight: 3, arbitrary: SCENARIO_STEPS },
        {
          weight: 2,
          arbitrary: fc.constantFrom(
            ...Object.values(QUEUE_SEQUENCES).map((s): Step[] => [...s])
          ),
        },
        { weight: 1, arbitrary: quickEdits }
      ),
      { minLength: 4, maxLength: 30, size: "max" }
    ),
    TAIL
  )
  .map(([groups, tail]) => [...groups.flat(), ...tail])
