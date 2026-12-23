import {
  and,
  erasedNow,
  erasedSince,
  heldTri,
  isUnknown,
  not,
  or,
  type KeyHold,
  type Tri,
  type Unknown,
} from "./journal-facts"
import {
  carriesAll,
  coversEdit,
  isBase,
  isNoop,
  settledNoop,
  wroteNothing,
  type EditFacts,
  type ExpectedBase,
} from "./journal-base"
import { mutationOf, isValued } from "./core-support"
import type {
  Key,
  MutationStatus,
  RowView,
  SectionLine,
  Values,
} from "../types"

/*
 * Судді оракула журналу (спека #810 §5.8): НТП (а) і (б), Б2, І-поле,
 * таблиця дій з прив'язкою до знімка (§5.3, §5.12) і «одна поверхня» (Б3).
 * Ж1–Ж4 (НВП — це Ж3) лишаються в `journal-model.ts`. Один модуль на обидва
 * раннери: кожен перекладає свою історію в `JudgedCall` одним адаптером.
 * Очікуване судді беруть лише з історії викликача, публічних фактів
 * (`MutationStatus`, `RowView`) і журналу записів фейка; ні ядра, ні його
 * діагностики вони не читають. Факти моделі (стирання, перечитування) з
 * «невідомо» Н-1…Н-5 — класифікатор `journal-facts.ts`; очікувана база,
 * покриття й «нічого не записано» — `journal-base.ts`, спільний з Ж1–Ж4.
 *
 * Розбіжність нинішнього коду — лише мітка із закритого переліку
 * `JOURNAL_EXCEPTIONS` (рядки ЗП §5.13), і лише коли умова шляху над записами
 * моделі збігається з рядком; решта суджень того самого кроку вимоглива.
 */

/** A row of §5.13: the old behaviour the oracle keeps as an exception and #813 removes. */
export type JournalException = "ЗП-3" | "ЗП-4"

/**
 * The closed list of old-code exceptions of the journal oracle, each a row
 * of §5.13. A label off the list is a demanding judgement: removing a row
 * turns its branch of the oracle on while the path condition stays. The label
 * type stands apart from the list, so the list can become empty.
 */
export const JOURNAL_EXCEPTIONS: readonly JournalException[] = ["ЗП-3", "ЗП-4"]

/** Whether an old-code exception still excuses a judgement: only a label on the list does. */
export const excused = (
  label: JournalException | undefined
): label is JournalException =>
  label !== undefined && JOURNAL_EXCEPTIONS.includes(label)

/** The judges of this module. */
export const JUDGES = [
  "НТП (а)",
  "НТП (б)",
  "Б2",
  "І-поле",
  "І-поле: виклик",
  "таблиця дій",
  "прив'язка",
  "одна поверхня",
  "НТП: немає run",
  "НТП: дія без run",
  // Ж3 моделі запису (`journal-model.ts`) у властивості з шапкою: лічильники
  // кроків рахують його перевірки над міченими викликами.
  "НВП (Ж3)",
] as const
export type JudgeName = (typeof JUDGES)[number]

/**
 * One judgement: it passes or fails; a failure is excused only by a label of
 * `JOURNAL_EXCEPTIONS` whose path condition (`path`) the records match.
 * `subjects` — the calls and action events the judgement is about: the
 * counters of their steps count it. `proof` — what the judgement
 * proves, given by every judge. One pipeline (`journal-verdict.ts`) makes of
 * it what each runner counts.
 */
export type Verdict = (
  judge: JudgeName,
  subjects: readonly object[],
  proof: Proof,
  pass: Tri,
  why: () => string,
  path?: () => JournalException | Unknown | undefined
) => void

/**
 * What a judgement proves. `"proof"` — an ordinary judgement. `{ cell }` — a
 * judgement of the action table (§5.12) in its cell. `"no proof"` — a
 * judgement of an action the current code cannot offer (`overwrite` before
 * #813): it is stably true, so it still fails a run, but no counter takes it
 * — cells, (step, judge) pairs, the units of the bound, exceptions fired.
 */
export type Proof = "proof" | { readonly cell: ActionCell } | "no proof"

export type JudgedState = MutationStatus["state"]

/**
 * A call of the write API as the judges see it — what the caller gave and the
 * public facts of it. Each runner fills it from its own history by one
 * adapter (the journal runner from `CallRecord`, the core runner from
 * `WriteCall`).
 */
export interface JudgedCall extends EditFacts {
  /** The runner's record of the call: the step tags hang on it. */
  readonly subject: object
  /** The base each field of the call goes with (`journal-base.ts`). */
  readonly expected: (field: string) => ExpectedBase
  /** The version the caller saw: `expectedVersion` (НТП (б) of a call without a base). */
  readonly seen: number | undefined
  /** The step of the call. */
  readonly step: number
  /** The other calls of the key at the call: host state, and whether in the journal. */
  readonly before: ReadonlyMap<
    JudgedCall,
    { readonly state: JudgedState; readonly inJournal: boolean }
  >
  /** The key at the call: a call of it in flight or a read of it held; unknown — Н-4. */
  readonly busyAt: KeyHold
  /** It joined the journal (not refused before it, not a local noop). */
  readonly accepted: () => boolean
  /** Refused `data.journal-full` before the journal. */
  readonly full: () => boolean
  /** In the journal now: in flight, or a refusal with the journal's actions. */
  readonly inJournal: () => boolean
  /** What the server answered each `run` of its current attempt (`undefined` — not yet). */
  readonly attemptRuns: () => readonly (string | undefined)[]
  /** The fate judge: its refusal offers `retry` — nothing written, a retryable code (client-write.md «Помилки»). */
  readonly retryable: () => boolean
}

const IN_FLIGHT: ReadonlySet<string> = new Set(["queued", "pending"])
const REFUSAL: ReadonlySet<string> = new Set(["failed", "conflict", "unknown"])

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const show = (v: unknown) => JSON.stringify(v ?? null)

/** A refusal held in the journal now (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): `failed` with `cancel`, `conflict`, `unknown`. */
export const refusalInJournal = (c: JudgedCall) =>
  REFUSAL.has(c.status()?.state ?? "") && c.inJournal()

/** The one-field header `update` with `baseValues`: the autosave write (§5.3). */
export const oneFieldBased = (c: JudgedCall) =>
  c.method === "update" &&
  c.base !== undefined &&
  Object.keys(c.values).length === 1

/**
 * «Що покрито» (§5.4): `newer` covers the refusal `older` — newer by call
 * order, the same action and line; an erased refusal by any newer call;
 * else every field of `older` is among the values of `newer`, and a refusal
 * with a base only by an `update` with a base. Unknown when only the
 * erasure of `older` would make it cover.
 */
export const covers = (newer: JudgedCall, older: JudgedCall): Tri =>
  newer.seq > older.seq &&
  newer.key === older.key &&
  or(coversEdit(newer, older), erasedNow(older.erased()))

// ── НТП (а) і Б2: дріт `run` ──

/**
 * НТП (а) (§5.8): the `run` of a header call with a base carries
 * `expectedValues` of each field equal to its expected base: the caller's or
 * the one a refused edit handed over (for `overwrite` — `server` of its
 * snapshot, its base). Б2 (§5.2): the `run` carries exactly the fields that
 * differ from the base of the caller, no more and no fewer.
 */
export function judgeWire(
  call: JudgedCall,
  run: { readonly values: Values; readonly expected: Values | undefined },
  verdict: Verdict
) {
  if (call.method !== "update" || call.base === undefined) return
  const base = call.base
  for (const f of Object.keys(run.values)) {
    const sent = run.expected?.[f]
    const expected = call.expected(f)
    verdict(
      "НТП (а)",
      [call.subject],
      "proof",
      run.expected !== undefined &&
        Object.hasOwn(run.expected, f) &&
        isBase(expected, sent),
      () =>
        `call ${call.seq} ${f}: expectedValues ${show(sent)}, its base ${show(expected.values)}, the caller's ${show(base[f])}`
    )
  }
  const sent = Object.keys(run.values)
  const changed = Object.keys(call.values)
  verdict(
    "Б2",
    [call.subject],
    "proof",
    sent.length === changed.length &&
      sent.every((f) => Object.hasOwn(call.values, f)),
    () =>
      `call ${call.seq}: the run carries ${sent.join(",")}, the call changes ${changed.join(",")}`
  )
}

/**
 * Б2 at the call (§5.2, the local `noop`): an `update` with a base settles as
 * a `noop` at once exactly when no field differs from the base, and then the
 * other mutations of the key stay as they were. Вирок — за полями, які
 * порахувала модель, а не за формою результату: `ok` без `run` для зміненого
 * поля — загублена правка.
 */
export function judgeNoop(call: JudgedCall, verdict: Verdict) {
  if (call.method !== "update" || call.base === undefined) return
  const owed = isNoop(call)
  const settled = settledNoop(call.key, call.status())
  const moved = [...call.before]
    .filter(
      ([p, at]) =>
        p.status()?.state !== at.state || p.inJournal() !== at.inJournal
    )
    .map(([p]) => p.seq)
  verdict(
    "Б2",
    [call.subject],
    "proof",
    owed === settled && (!owed || moved.length === 0),
    () =>
      `call ${call.seq} changes ${Object.keys(call.values).join(",") || "nothing"}: ${settled ? "a local noop" : `status ${call.status()?.state}`}, moved calls ${moved.join(",") || "none"}`
  )
}

// ── НТП (б): наслідок на фейку ──

/** A write of the fake server: an own `run` of a call, or a foreign change. */
export interface JudgedWrite {
  readonly key: Key
  /** The row version after the write. */
  readonly version: number
  /** The call of an own write (its `run` committed); `undefined` — foreign. */
  readonly own: JudgedCall | undefined
  /** The header fields it wrote. */
  readonly fields: readonly string[]
  /** The line cells it wrote. */
  readonly cells: readonly { readonly line: Key; readonly field: string }[]
  /** An own write: the value of its cell on the fake just before it. */
  readonly prior?: (field: string) => unknown
}

const touches = (w: JudgedWrite, call: JudgedCall, field: string) =>
  call.method === "line"
    ? w.cells.some((c) => c.line === call.line && c.field === field)
    : w.fields.includes(field)

/**
 * НТП (б) (§5.8): the consequence on the fake. A call with a base
 * (`update`, `updateLine`, `overwrite`) — CAS by value (ADR-0170): its write
 * is condemned when the cell on the fake just before it differs from the
 * expected base. A call without a base — by the author: the last write
 * of the field before it was a foreign one after the caller's
 * `expectedVersion`, not equal values (in А1 the foreign write sets the very
 * value P carries).
 */
export function judgeWrite(
  writes: readonly JudgedWrite[],
  at: number,
  verdict: Verdict
) {
  const own = writes[at]!
  const call = own.own!
  for (const f of Object.keys(call.values)) {
    if (call.base !== undefined) {
      const expected = call.expected(f)
      const prior = own.prior?.(f)
      verdict(
        "НТП (б)",
        [call.subject],
        "proof",
        isBase(expected, prior),
        () =>
          `call ${call.seq} ${call.line ?? ""} ${f}: an own write at ${own.version} over ${show(prior)} on the fake, its base ${show(expected.values)}`
      )
      continue
    }
    let last: JudgedWrite | undefined
    for (let i = at - 1; i >= 0 && last === undefined; i--)
      if (writes[i]!.key === own.key && touches(writes[i]!, call, f))
        last = writes[i]
    const unseen =
      last !== undefined &&
      last.own === undefined &&
      (call.seen === undefined || last.version > call.seen)
    verdict(
      "НТП (б)",
      [call.subject],
      "proof",
      !unseen,
      () =>
        `call ${call.seq} ${f}: an own write at ${own.version} over a foreign write at ${last?.version}, the caller saw ${call.seen}`
    )
  }
}

// ── І-поле (§5.4) ──

/**
 * І-поле after a step: no refusal in the journal is covered by another call
 * of the journal, live or settled. Old code (ЗП-3) replaces only at the call
 * on a free key: a covering call made while the key was busy, while the
 * refusal was still in flight (it settled after, В22), or before the refusal
 * was erased (А2), leaves it in place. Not an edit with a base that wrote
 * nothing, covered by one with a base: that one leaves at its settle too, so
 * the judgement is demanding.
 */
export function judgeCovered(calls: readonly JudgedCall[], verdict: Verdict) {
  for (const older of calls) {
    if (!refusalInJournal(older)) continue
    const covering = calls
      .filter((m) => m.accepted())
      .map((m) => [m, covers(m, older)] as const)
      .filter(([, c]) => c !== false)
    const sure = covering.filter(([, c]) => c === true).map(([m]) => m)
    const maybe = covering.find(([, c]) => isUnknown(c))?.[1]
    const oldPath = (m: JudgedCall): Tri => {
      const at = m.before.get(older)
      if (
        older.method === "update" &&
        older.base !== undefined &&
        coversEdit(m, older) &&
        wroteNothing(older)
      )
        return erasedNow(older.erased())
      return or(
        heldTri(m.busyAt),
        at === undefined || IN_FLIGHT.has(at.state),
        erasedSince(older.erased(), m.step)
      )
    }
    verdict(
      "І-поле",
      [older.subject, ...covering.map(([m]) => m.subject)],
      "proof",
      sure.length > 0 ? false : (maybe ?? true),
      () =>
        `call ${older.seq} (${older.status()?.state}) stays covered by ${sure.map((m) => m.seq).join(",")}`,
      () => {
        // Виклик, що, можливо, покриває, теж має пройти умову шляху.
        const path = and(
          ...covering.map(([m, c]) =>
            c === true ? oldPath(m) : or(oldPath(m), c)
          )
        )
        return path === true ? "ЗП-3" : path === false ? undefined : path
      }
    )
  }
}

/**
 * І-поле at a call: a refusal the call took out of the journal (old code:
 * `place` on a free key) must be one it covers. Old code replaces a refusal
 * with a base by a call without one too (ЗП-3).
 */
export function judgeReplaced(
  call: JudgedCall,
  replaced: readonly JudgedCall[],
  verdict: Verdict
) {
  for (const older of replaced)
    verdict(
      "І-поле: виклик",
      [older.subject, call.subject],
      "proof",
      covers(call, older),
      () =>
        `call ${call.seq} replaced call ${older.seq}, which it does not cover`,
      // ЗП-3 (В6): старий код замінює й відмову з базою викликом без бази —
      // лише ту, чиї поля той виклик несе, у тій самій клітинці.
      () =>
        older.base !== undefined &&
        call.base === undefined &&
        carriesAll(call, older)
          ? "ЗП-3"
          : undefined
    )
}

/**
 * Межа журналу (§5.4): a call that covers a refusal in the journal does not
 * grow it, so it is never refused `data.journal-full`. Old code replaces only
 * on a free key, so a covering call on a busy key grows the journal (ЗП-3).
 */
export function judgeFull(call: JudgedCall, verdict: Verdict) {
  if (!call.full()) return
  const refusals = [...call.before]
    .filter(([, at]) => REFUSAL.has(at.state) && at.inJournal)
    .map(([p]) => [p, covers(call, p)] as const)
  const covered = refusals.filter(([, c]) => c === true).map(([p]) => p)
  const maybe = refusals.find(([, c]) => isUnknown(c))
  if (covered.length === 0 && maybe === undefined) return
  verdict(
    "І-поле: виклик",
    [
      call.subject,
      ...refusals.filter(([, c]) => c !== false).map(([p]) => p.subject),
    ],
    "proof",
    covered.length > 0 ? false : (maybe![1] as Unknown),
    () =>
      `call ${call.seq}: data.journal-full while it covers ${covered.map((p) => p.seq).join(",")}`,
    () => {
      const busy = heldTri(call.busyAt)
      return busy === true ? "ЗП-3" : busy === false ? undefined : busy
    }
  )
}

// ── Таблиця дій (§5.12) і «одна поверхня» (Б3) ──

type ActionName = "retry" | "cancel" | "dismiss" | "overwrite"

/**
 * The cells of the action table (§5.12): kind of mutation × state × whether
 * `server` is known. `server` tells the actions apart only for a one-field
 * header `update` with a base; for the other kinds `conflict` is one cell.
 * `perform` judges as an `update` (the core runner has it, the journal runner
 * has not).
 */
export const ACTION_CELLS = [
  "one-field failed",
  "one-field conflict, server known",
  "one-field conflict, no server",
  "one-field unknown",
  "one-field erased",
  "update failed",
  "update conflict",
  "update unknown",
  "update erased",
  "line failed",
  "line conflict",
  "line unknown",
  "line erased",
  "markDeletion failed",
  "markDeletion conflict",
  "markDeletion unknown",
  "markDeletion erased",
] as const
export type ActionCell = (typeof ACTION_CELLS)[number]

const cellOf = (
  c: JudgedCall,
  state: JudgedState,
  erased: boolean,
  server: { readonly value: unknown } | undefined
): ActionCell => {
  const kind =
    c.method === "line" || c.method === "markDeletion"
      ? c.method
      : oneFieldBased(c)
        ? "one-field"
        : "update"
  const column = erased
    ? "erased"
    : state === "conflict" && kind === "one-field"
      ? server === undefined
        ? "conflict, no server"
        : "conflict, server known"
      : state
  return `${kind} ${column}` as ActionCell
}

/** `server` (§5.3): the field of the row the view shows; none — not shown. */
export const serverOf = (row: RowView | undefined, field: string) =>
  row === undefined || !isValued(row) || !Object.hasOwn(row.values, field)
    ? undefined
    : { value: row.values[field] }

const ACTIONS: readonly ActionName[] = [
  "retry",
  "cancel",
  "dismiss",
  "overwrite",
]

/**
 * The action table (§5.12) after a step, for each refusal held in the
 * journal: each action — `retry`, `cancel`, `dismiss`, `overwrite` — is
 * offered exactly when the cell of its kind, state and `server` names it, a
 * judgement per action. Old code (ЗП-4) excuses only the actions its row
 * names: the missing `overwrite` of a one-field mutation with a base; the
 * missing `dismiss` and the extra `cancel` of an erased refusal. The other
 * actions of the cell are judged demanding.
 */
export function judgeActions(
  calls: readonly JudgedCall[],
  rowOf: (key: Key) => RowView | undefined,
  verdict: Verdict
) {
  for (const c of calls) {
    if (!refusalInJournal(c)) continue
    const status = c.status()!
    const row = rowOf(c.key)
    const known = erasedNow(c.erased())
    // Стирання невідоме — жодна дія клітинки не судиться: одне «невідомо» на відмову.
    if (isUnknown(known)) {
      verdict("таблиця дій", [c.subject], "proof", known, () => `call ${c.seq}`)
      continue
    }
    const erased = known
    const [field] = Object.keys(c.values)
    const server =
      oneFieldBased(c) && field !== undefined ? serverOf(row, field) : undefined
    const want = new Set<ActionName>()
    if (erased) want.add("dismiss")
    else if (status.state === "failed") {
      want.add("cancel")
      if (c.retryable()) want.add("retry")
    } else if (status.state === "conflict") {
      want.add("cancel")
      if (server !== undefined) want.add("overwrite")
    } else want.add("dismiss")
    // «Повторити» — лише над рядком не прихованим і не `removed` (§5.3); без
    // рядка у вигляді його не видно, тож тоді `retry` не судиться.
    const hiddenRow =
      row !== undefined && (row.state === "removed" || row.state === "hidden")
    if (hiddenRow) want.delete("retry")
    const unjudgedRetry =
      row === undefined && status.state === "failed" && !erased
    // `overwrite` статус не пропонує: у нинішньому коді його немає (ЗП-4).
    const has = (a: ActionName) => a !== "overwrite" && status[a] !== undefined
    const cell = cellOf(c, status.state, erased, server)
    for (const a of ACTIONS) {
      // Ключа не показує жоден вигляд (Н-3): «Повторити» не судиться, але не
      // мовчки — «невідомо» з причиною, як невідоме стирання вище.
      if (a === "retry" && unjudgedRetry) {
        verdict(
          "таблиця дій",
          [c.subject],
          "proof",
          { unknown: "Н-3" },
          () => `call ${c.seq}: retry over a key no view shows`
        )
        continue
      }
      const wanted = want.has(a)
      const offered = has(a)
      verdict(
        "таблиця дій",
        [c.subject],
        // `overwrite` статус не пропонує ніколи (до #813): його судження
        // стало-істинне й нічого не доводить.
        a === "overwrite" ? "no proof" : { cell },
        wanted === offered,
        () =>
          `call ${c.seq} ${status.state}${erased ? " erased" : ""}: ${a} ${offered ? "offered" : "not offered"}, the table ${wanted ? "names" : "does not name"} it`,
        () => {
          // Рядок ЗП-4 називає лише ці дії; решта дій клітинки — вимогливо.
          if (a === "overwrite" && wanted && !offered) return "ЗП-4"
          if (erased && a === "dismiss" && wanted && !offered) return "ЗП-4"
          if (erased && a === "cancel" && !wanted && offered) return "ЗП-4"
          return undefined
        }
      )
    }
  }
}

/** The local refusals judged against the row: once per attempt, at the step that shows it first. */
const localSeen = new WeakMap<object, string>()

/**
 * НТП (§5.8, В3): a refusal `conflict` held in the journal came from the
 * server's answer to its last `run`, or the attempt sent none — the start
 * pre-check refused it locally; a `run` the server answered otherwise never
 * turns into `conflict`. A local refusal of an edit with a base is owed: at
 * the step it shows, some expected base differs from the confirmed value
 * (`confirmed`; a row or a field not confirmed is not judged).
 */
export function judgeNoRun(
  calls: readonly JudgedCall[],
  confirmed: (call: JudgedCall) => ConfirmedCells | undefined,
  verdict: Verdict
) {
  for (const c of calls) {
    const status = c.status()
    if (status?.state !== "conflict" || !c.inJournal()) continue
    const runs = c.attemptRuns()
    const last = runs[runs.length - 1]
    verdict(
      "НТП: немає run",
      [c.subject],
      "proof",
      runs.length === 0 || last === "command.conflict",
      () =>
        `call ${c.seq} conflict after runs answered ${runs.map(String).join(",")}`
    )
    if (runs.length > 0 || c.base === undefined) continue
    if (localSeen.get(c.subject) === status.id) continue
    localSeen.set(c.subject, status.id)
    const cells = confirmed(c)
    const fields = Object.keys(c.values)
    if (cells === undefined || !fields.every((f) => cells.holds(f))) continue
    verdict(
      "НТП: немає run",
      [c.subject],
      "proof",
      not(and(...fields.map((f) => isBase(c.expected(f), cells.values[f])))),
      () =>
        `call ${c.seq} conflict without a run, every base ${show(fields.map((f) => c.expected(f).values))} equals the confirmed value`
    )
  }
}

/** The confirmed cells of a header or a line a view shows. */
export interface ConfirmedCells {
  readonly values: Values
  /** The field is there and not stale. */
  readonly holds: (field: string) => boolean
}

/** The confirmed cells of the header, or of the line of a delta; `undefined` — not confirmed. */
export const confirmedCells = (
  c: JudgedCall,
  row: RowView | undefined,
  line?: SectionLine
): ConfirmedCells | undefined => {
  if (!isValued(row) || row.stale === true) return undefined
  if (c.method === "line")
    return line === undefined
      ? undefined
      : {
          values: line.values,
          holds: (f) => Object.hasOwn(line.values, f),
        }
  return {
    values: row.values,
    holds: (f) => Object.hasOwn(row.values, f) && !row.staleFields.includes(f),
  }
}

/**
 * «Одна поверхня» (Б3) after a step: `RowView.mutation` of a key is the
 * mutation of a call's current attempt with its state (`queued` shows as
 * `pending`); a call settled by an action or replaced never shows there.
 */
export function judgeSurface(
  calls: readonly JudgedCall[],
  keys: readonly Key[],
  rowOf: (key: Key) => RowView | undefined,
  verdict: Verdict
) {
  for (const k of keys) {
    const shown = mutationOf(rowOf(k))
    if (shown === undefined) continue
    const owner = calls.find((c) => c.key === k && c.status()?.id === shown.id)
    const state = owner?.status()?.state
    verdict(
      "одна поверхня",
      owner === undefined ? [] : [owner.subject],
      "proof",
      owner !== undefined &&
        state !== "settled" &&
        (state === shown.state ||
          (state === "queued" && shown.state === "pending")),
      () =>
        `${k}: the row shows ${shown.id} ${shown.state}, the call ${owner?.seq} status ${state}`
    )
  }
}

/** An action the model took from a snapshot, as the binding judge sees it. */
export interface JudgedAction {
  readonly subject: object
  readonly call: JudgedCall
  readonly what: ActionName
  /** The snapshot's status is the call's current one and offers the action (`held`). */
  readonly held: boolean
  /** The snapshot's status state. */
  readonly state: JudgedState
  /** `server` of the snapshot and now (§5.3). */
  readonly then: { readonly value: unknown } | undefined
  readonly now: { readonly value: unknown } | undefined
  /** The call is still the carrier of its field: no newer call carrying it is in the journal. */
  readonly carrier: boolean
  /** The action changed the journal (a new attempt, a new mutation, the call left). */
  readonly effect: boolean
  /** The `update` an `overwrite` made, if it made one. */
  readonly made: JudgedCall | undefined
  /** A `run` of the call went to the transport after the action (in its step). */
  readonly sent: boolean
}

/**
 * Прив'язка до знімка (§5.3, §5.8 НТП: «дія зі старого знімка не змінює ні
 * журналу, ні транспорту»): an action acts only over what its snapshot
 * showed — the same attempt, and for `cancel` in `conflict` and `overwrite`
 * of a one-field mutation with a base the same `server`; `overwrite` only
 * over the carrier of the field. Old code (ЗП-4): no field actions, so
 * `cancel` is not bound to `server`, and `overwrite` is the caller's own
 * `update`, which always writes.
 */
export function judgeAction(a: JudgedAction, verdict: Verdict) {
  // НТП (§5.8): `cancel` і `dismiss`, що подіяли, транспорту не змінюють —
  // мутація пішла з журналу, її `run` більше не йде.
  if ((a.what === "cancel" || a.what === "dismiss") && a.effect)
    verdict(
      "НТП: дія без run",
      [a.subject, a.call.subject],
      "proof",
      !a.sent,
      () => `${a.what} of call ${a.call.seq} sent a run of it`
    )
  const field =
    a.call.base === undefined ? undefined : Object.keys(a.call.values)[0]
  const bound = oneFieldBased(a.call) && field !== undefined
  const sameServer = same(a.then?.value, a.now?.value) && !!a.then === !!a.now
  const expected =
    a.what === "overwrite"
      ? bound &&
        a.held &&
        a.state === "conflict" &&
        a.then !== undefined &&
        sameServer &&
        a.carrier
      : a.held &&
        !(a.what === "cancel" && bound && a.state === "conflict" && !sameServer)
  verdict(
    "прив'язка",
    [a.subject, a.call.subject],
    "proof",
    expected === a.effect,
    () =>
      `${a.what} of call ${a.call.seq} from a ${a.state} snapshot: ${a.effect ? "acted" : "did nothing"}, the snapshot ${a.held ? "held" : "not held"}, server ${show(a.then?.value)} → ${show(a.now?.value)}, carrier ${a.carrier}`,
    () => {
      if (
        a.effect &&
        !expected &&
        (a.what === "overwrite" || (a.what === "cancel" && a.held))
      )
        return "ЗП-4"
      // `overwrite` покриває відмову, тож журнал не росте (§5.4); старий код
      // замінює лише на вільному ключі й на зайнятому відмовляє межею (ЗП-3).
      if (a.effect || a.made?.full() !== true) return undefined
      const busy = heldTri(a.made.busyAt)
      return busy === true ? "ЗП-3" : busy === false ? undefined : busy
    }
  )
}
