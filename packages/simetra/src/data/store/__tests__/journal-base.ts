import type { WriteFate } from "simetra/model"
import type { Key, MutationStatus, Values } from "../types"
import type { AnyMutationStatus } from "./core-support"
import {
  and,
  erasedNow,
  isErasure,
  isUnknown,
  not,
  or,
  type Erasure,
  type Tri,
  type Unknown,
} from "./journal-facts"

/*
 * Один власник чотирьох фактів моделі (`docs/architecture/client-write.md`
 * «`update`: база — клітинки й версія», «Передача бази»): поля,
 * що відрізняються від бази виклику (таблиця відкидання), «нічого не
 * записано», покриття відмови новішим викликом і очікувана база виклику. Їх
 * читають обидві родини суддів — Ж1–Ж4 (`journal-model.ts`) і НТП з І-полем
 * (`journal-invariants.ts`); самі судження лишаються в них. Вхід — історія
 * викликів, публічний стан мутації й доля з фактів фейка
 * (`write-fate-judge.ts`): ні функцій ядра, ні його стану модуль не читає.
 * Спільний факт — спільна сліпота, тож його тримає самотест з літеральними
 * очікуваннями (`journal-base.test.ts`).
 */

/** A call of the write API as the facts see it; each runner fills it from its own history. */
export interface EditFacts {
  readonly seq: number
  readonly key: Key
  /** The action of the call: one covers only its own kind. */
  readonly method: "update" | "create" | "line" | "markDeletion"
  /** The line of a delta. */
  readonly line: Key | undefined
  /** The fields the call changes: those equal to its base are out ({@link changedOf}). */
  readonly values: Values
  /** `baseValues` of the caller. */
  readonly base: Values | undefined
  /** The host status of its current attempt. */
  readonly status: () => AnyMutationStatus | undefined
  /** What the fake did with its current attempt (`write-fate-judge.ts`). */
  readonly fate: () => WriteFate
  /** A host saw its attempt leave the key queue for its start. */
  readonly started: () => boolean
  /** Whether its fields were erased while it was in the journal. */
  readonly erased: () => Erasure
}

const JOURNAL: ReadonlySet<MutationStatus["state"]> = new Set([
  "queued",
  "pending",
  "failed",
  "conflict",
  "unknown",
])
const REFUSAL: ReadonlySet<string> = new Set(["failed", "conflict", "unknown"])

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/**
 * «Таблиця відкидання», row 1 (field-refusal spec §5.2): the fields of an
 * `update` that differ from the base its caller gave; without a base — all.
 * Модель рахує сама, з даного викликачем: ні черга, ні відповідь ядра на це
 * не впливають, тож хибне «рівне» ядра тут не повториться.
 */
export const changedOf = (values: Values, base: Values | undefined): Values =>
  base === undefined
    ? values
    : Object.fromEntries(
        Object.entries(values).filter(([f, v]) => !same(v, base[f]))
      )

/** How many fields the discard took out: the base covers every given field. */
export const discardedOf = (c: Pick<EditFacts, "values" | "base">) =>
  Object.keys(c.base ?? c.values).length - Object.keys(c.values).length

/** The call changes nothing: the core owes a local `noop`. */
export const isNoop = (c: Pick<EditFacts, "values" | "base">) =>
  c.base !== undefined && Object.keys(c.values).length === 0

/** The status right after the call is the one of a local `noop` over the key. */
export const settledNoop = (
  key: Key,
  status: AnyMutationStatus | undefined
) => {
  const result = status?.state === "settled" ? status.result : undefined
  return (
    result?.ok === true &&
    result.key === key &&
    [result.rows, result.writtenVersions].every(
      (of) => of.length === 1 && of[0] === undefined
    )
  )
}

/** The attempt ended with a refusal, still in the journal or out of it. */
export const refused = (c: EditFacts) => {
  const s = c.status()
  return (
    s !== undefined &&
    (REFUSAL.has(s.state) || (s.state === "settled" && s.result?.ok === false))
  )
}

/** «Нічого не записано»: the attempt ended refused, and the fake wrote nothing and said so. */
export const wroteNothing = (c: EditFacts) =>
  refused(c) && c.fate() === "not_applied"

/** The same cell kind, and every field of `older` among the values of `newer`. */
export const carriesAll = (
  newer: Pick<EditFacts, "method" | "line" | "values">,
  older: Pick<EditFacts, "method" | "line" | "values">
) =>
  newer.method === older.method &&
  newer.line === older.line &&
  Object.keys(older.values).every((f) => Object.hasOwn(newer.values, f))

/**
 * «Покриття»: a `create` of the key covers an older one whatever they carry;
 * otherwise a newer call of the key carries every field of `older`; an edit
 * with a base is covered only by an edit with a base (a call without one does
 * not prove what the user saw).
 */
export const coversEdit = (newer: EditFacts, older: EditFacts) =>
  newer.seq > older.seq &&
  newer.key === older.key &&
  ((newer.method === "create" && older.method === "create") ||
    carriesAll(newer, older)) &&
  (older.base === undefined || newer.base !== undefined)

/**
 * «Що покрито» (field-refusal spec §5.4): {@link coversEdit}, and an erased
 * refusal by any newer call of the key. Unknown when only the erasure of
 * `older` would make it cover.
 */
export const covers = (newer: EditFacts, older: EditFacts): Tri =>
  newer.seq > older.seq &&
  newer.key === older.key &&
  or(coversEdit(newer, older), erasedNow(older.erased()))

/** The attempt settled `ok`. */
export const settledOk = (c: EditFacts) => {
  const s = c.status()
  return s?.state === "settled" && s.result?.ok === true
}

/**
 * The base a field may go with: one value, or two — the caller's and the
 * handed over one — when the erasure of the refused edit is unknown
 * (`journal-facts.ts`). A value outside them is wrong either way, so an
 * unknown fact never hides a base nobody gave.
 */
export interface ExpectedBase {
  readonly values: readonly unknown[]
  readonly unknown?: Unknown
}

/** Whether `value` is the expected base: unknown only among the candidates. */
export const isBase = (expected: ExpectedBase, value: unknown): Tri =>
  !expected.values.some((v) => same(v, value))
    ? false
    : (expected.unknown ?? true)

/** The expected base differs from the one the caller gave: surely handed over. */
export const handedOver = (c: EditFacts, expected: ExpectedBase, f: string) =>
  c.base !== undefined && isBase(expected, c.base[f]) === false

/**
 * Which refusals of one run leave for a newer call, and the «очікувана база»
 * of every call. A refusal leaves once a newer call of the journal covers it;
 * one the server may have written (`unknown`) — only for a call made over it,
 * or once the covering one settled `ok`: at its own settle the user has not
 * seen it yet. A refused header edit with a base that wrote nothing hands its
 * bases to the nearest newer header call of its fields, when that one covers
 * it, still waits and was made from the refused values. The answer depends on
 * which calls stood in the journal at that moment, so the runner tells the
 * moments: around each call and action, and after each step.
 */
export function expectedBases<C extends EditFacts>() {
  /** The calls in the journal at the last moment, in call order. */
  let journal: C[] = []
  /** The calls that had not started at the last moment. */
  let waiting = new Set<C>()
  /** Handed over bases by call and field; else the caller's. */
  const handed = new Map<C, Map<string, ExpectedBase>>()
  const left = new Map<C, Tri>()
  /** A call the core has not returned yet: its status is not public. */
  let entrant: C | undefined
  /** A call inside its `retry`: its status is of the old attempt. */
  let retrying: C | undefined

  const given = (c: C, f: string): ExpectedBase =>
    handed.get(c)?.get(f) ?? { values: [c.base?.[f]] }

  /** Which refusals leave, and what the nearest newer edit takes from each. */
  const supersede = () => {
    for (const older of journal) {
      if (older === retrying || older === entrant || left.get(older) === true)
        continue
      if (!refused(older)) continue
      const later = journal.filter(
        (c) => c.seq > older.seq && c.key === older.key
      )
      // Стерта новіша — стирання всієї черги: публічний стан каже це раніше,
      // ніж історія прогону датує стирання старшої. `dropped` закриття чи
      // зміни сесії полів не стирає.
      const erased = or(
        erasedNow(older.erased()),
        later.some((c) => isErasure(c.status()))
      )
      // Та, що чекала в черзі, вийшла зі стиранням і не покриває нікого; та,
      // що стартувала, ще стояла й осіла стертою згодом.
      const standing = later.filter(
        (c) => c.status()?.state !== "dropped" || c.started()
      )
      const silent = wroteNothing(older)
      const by = standing.filter((c) => silent || c === entrant || settledOk(c))
      const edited = by.some((c) => coversEdit(c, older))
      const leaves = or(edited, by.length > 0 && erased)
      if (leaves === false) continue
      left.set(older, leaves)
      const based = older.method === "update" && older.base !== undefined
      if (!edited || !silent || !based) continue
      const fields = Object.keys(older.values)
      const nearest = standing.find(
        (c) =>
          c.method === "update" &&
          fields.some((f) => Object.hasOwn(c.values, f))
      )!
      const takes = and(
        not(erased),
        coversEdit(nearest, older) && waiting.has(nearest),
        ...fields.map((f) => isBase(given(nearest, f), older.values[f]))
      )
      if (takes === false) continue
      const cells = handed.get(nearest) ?? new Map<string, ExpectedBase>()
      for (const f of fields) {
        const from = given(older, f)
        if (!isUnknown(takes)) {
          cells.set(f, from)
          continue
        }
        // Однакова база з обох боків відома, хоч передача — ні.
        const own = given(nearest, f)
        const other = from.values.filter(
          (v) => !own.values.some((o) => same(o, v))
        )
        if (other.length > 0)
          cells.set(f, { values: [...own.values, ...other], unknown: takes })
      }
      handed.set(nearest, cells)
    }
  }

  /** A moment: the refusals since the last one act, then the calls out of the journal go. */
  const sync = () => {
    if (entrant !== undefined) return
    supersede()
    journal = journal.filter(
      (c) =>
        c === retrying ||
        (left.get(c) !== true && JOURNAL.has(c.status()?.state ?? "settled"))
    )
    waiting = new Set(
      journal.filter((c) => c !== retrying && c.status()?.state === "queued")
    )
  }

  /** The entrant stands in the journal before its start is judged: the user saw what it covers. */
  const enter = () => {
    if (entrant === undefined || journal.includes(entrant)) return
    journal.push(entrant)
    waiting.add(entrant)
    supersede()
  }

  return {
    sync,
    /** Before the core sees the call. */
    calling: (c: C) => {
      sync()
      entrant = c
    },
    /** The call returned: `joined` — it entered the journal. */
    called: (joined: boolean) => {
      if (joined) enter()
      entrant = undefined
      sync()
    },
    /** Before a `retry` of the call that takes effect, and after it. */
    retrying: (c: C) => {
      sync()
      retrying = c
    },
    retried: () => {
      retrying = undefined
      sync()
    },
    /** Before a `cancel` or `dismiss` that takes effect: the call goes by the user, not by a newer one. */
    acted: (c: C) => {
      sync()
      journal = journal.filter((other) => other !== c)
    },
    /** The base the field of the call goes with; a `run` inside the call asks before it returned. */
    baseOf: (c: C, f: string): ExpectedBase => {
      if (c === entrant) enter()
      else sync()
      return given(c, f)
    },
    /** The refusal left for a newer call that covers it. */
    leftFor: (c: C): Tri => left.get(c) ?? false,
  }
}
export type ExpectedBases<C extends EditFacts> = ReturnType<
  typeof expectedBases<C>
>
