import type { CommandError } from "simetra/model"
import { expect } from "vitest"

/*
 * Одна таблиця сценаріїв `run` для пакетів проведення (`docs/architecture/posting.md`
 * «Операції й пакет»). Її проходять двоє: фейк сервера T4 (unit) і справжній T3
 * над базою (DB). Моделі журналу доводять поведінку на фейку, тож правило фейка,
 * інше за серверне, дало б хибне зелене саме там, де губиться введене.
 *
 * Модуль живе тут, а не в `src/data`: його бере й пакет `designer`.
 */

/** The document before the command; `absent` — no row under the id. */
export type DocumentState = "absent" | "draft" | "posted" | "marked"

/** The value of the one header field the scenarios write. */
export type FieldValue = "old" | "new" | "foreign"

/** One operation of the batch; `own` — it carries the version the client read. */
export interface ScenarioStep {
  readonly action: "create" | "update" | "post" | "unpost" | "markDeletion"
  readonly own?: true
  /** The base of the field of an `update` (`expectedValues`). */
  readonly base?: FieldValue
  readonly mark?: boolean
}

export interface RunScenario {
  readonly name: string
  readonly given: DocumentState
  /** Another user changed the row after the client read it. */
  readonly foreign?: true
  /** The posting hook of the application refuses, as on a shortage. */
  readonly hookRefuses?: true
  /** The request names another row version epoch than the database has. */
  readonly otherEpoch?: true
  readonly batch: readonly ScenarioStep[]
  readonly expected:
    | { readonly state: DocumentState; readonly value: FieldValue }
    | {
        readonly refusal: Pick<
          CommandError,
          "code" | "reason" | "path" | "problems"
        >
      }
}

const post = { action: "post" } as const
const own = { own: true } as const
const update = { action: "update", ...own } as const
const again = { action: "update" } as const
const unpost = { action: "unpost", ...own } as const
const mark = { action: "markDeletion", mark: true } as const
const unmark = { action: "markDeletion", mark: false } as const
const create = { action: "create" } as const

const VERSION = { code: "command.conflict", reason: "version" } as const
const NO_CHAIN = { code: "command.invalid", path: "expectedVersion" } as const
// Місце й слова відмови хука несе лише перелік причин.
const SHORTAGE = {
  code: "command.rejected",
  reason: "shortage",
  problems: [{ code: "shortage" }],
} satisfies Pick<CommandError, "code" | "reason" | "problems">
const invalid = (reason: string) =>
  ({ code: "command.invalid", reason }) as const

export const RUN_SCENARIOS: readonly RunScenario[] = [
  {
    name: "[post] of a draft",
    given: "draft",
    batch: [{ ...post, ...own }],
    expected: { state: "posted", value: "old" },
  },
  {
    name: "[unpost] of a posted document",
    given: "posted",
    batch: [unpost],
    expected: { state: "draft", value: "old" },
  },
  {
    name: "[update, post] of a draft",
    given: "draft",
    batch: [update, post],
    expected: { state: "posted", value: "new" },
  },
  {
    name: "[update, post] of a posted document",
    given: "posted",
    batch: [update, post],
    expected: { state: "posted", value: "new" },
  },
  {
    name: "[create, post]",
    given: "absent",
    batch: [create, post],
    expected: { state: "posted", value: "new" },
  },
  {
    name: "[unpost, markDeletion] of a posted document",
    given: "posted",
    batch: [unpost, mark],
    expected: { state: "marked", value: "old" },
  },

  // Чужа зміна між читанням і командою.
  {
    name: "[post] after a foreign change",
    given: "draft",
    foreign: true,
    batch: [{ ...post, ...own }],
    expected: { refusal: VERSION },
  },
  {
    name: "[unpost] after a foreign change",
    given: "posted",
    foreign: true,
    batch: [unpost],
    expected: { refusal: VERSION },
  },
  {
    name: "[update, post] of a draft after a foreign change",
    given: "draft",
    foreign: true,
    batch: [update, post],
    expected: { refusal: VERSION },
  },
  {
    name: "[update, post] of a posted document after a foreign change",
    given: "posted",
    foreign: true,
    batch: [update, post],
    expected: { refusal: VERSION },
  },
  {
    name: "[unpost, markDeletion] after a foreign change",
    given: "posted",
    foreign: true,
    batch: [unpost, mark],
    expected: { refusal: VERSION },
  },

  // Стан документа.
  {
    name: "[post] of a posted document",
    given: "posted",
    batch: [{ ...post, ...own }],
    expected: { refusal: invalid("posted") },
  },
  {
    name: "[post] of a marked document",
    given: "marked",
    batch: [{ ...post, ...own }],
    expected: { refusal: invalid("deletion-marked") },
  },
  {
    name: "[update, post] of a marked document: the second operation refuses",
    given: "marked",
    batch: [update, post],
    expected: { refusal: invalid("deletion-marked") },
  },
  {
    name: "[unpost] of a draft",
    given: "draft",
    batch: [unpost],
    expected: { refusal: invalid("not-posted") },
  },
  {
    name: "[unpost, markDeletion] of a draft",
    given: "draft",
    batch: [unpost, mark],
    expected: { refusal: invalid("not-posted") },
  },
  {
    name: "[update] of a posted document",
    given: "posted",
    batch: [update],
    expected: { state: "posted", value: "new" },
  },
  {
    name: "[update] of a posted document judged by its base",
    given: "posted",
    batch: [{ ...update, base: "old" }],
    expected: { state: "posted", value: "new" },
  },
  {
    name: "[update] of a posted document after a foreign change",
    given: "posted",
    foreign: true,
    batch: [update],
    expected: { refusal: VERSION },
  },
  {
    name: "[update] of a draft stays a draft",
    given: "draft",
    batch: [update],
    expected: { state: "draft", value: "new" },
  },
  {
    name: "[update, update] of a posted document: the last one posts",
    given: "posted",
    batch: [update, again],
    expected: { state: "posted", value: "new" },
  },
  {
    name: "[update, update] of a draft stays a draft",
    given: "draft",
    batch: [update, again],
    expected: { state: "draft", value: "new" },
  },
  {
    name: "[update, post, update] of a posted document",
    given: "posted",
    batch: [update, post, again],
    expected: { state: "posted", value: "new" },
  },
  {
    name: "[update, unpost] of a posted document",
    given: "posted",
    batch: [update, { action: "unpost" }],
    expected: { refusal: invalid("reopen-without-post") },
  },
  {
    name: "[update, markDeletion] of a posted document",
    given: "posted",
    batch: [update, mark],
    expected: { refusal: invalid("reopen-without-post") },
  },
  {
    // Зняття позначки нікого не проводить і не скасовує: `update` уже провів
    // документ знову, і проведеному відмовляє ядро позначки.
    name: "[update, markDeletion mark:false] of a posted document",
    given: "posted",
    batch: [update, unmark],
    expected: { refusal: invalid("posted") },
  },
  {
    name: "[update, markDeletion] of a draft",
    given: "draft",
    batch: [update, mark],
    expected: { state: "marked", value: "new" },
  },
  {
    name: "[unpost, update] of a posted document",
    given: "posted",
    batch: [unpost, again],
    expected: { state: "draft", value: "new" },
  },
  {
    name: "[unpost, update, markDeletion] of a posted document",
    given: "posted",
    batch: [unpost, again, mark],
    expected: { state: "marked", value: "new" },
  },
  {
    name: "[markDeletion] of a posted document",
    given: "posted",
    batch: [{ ...mark, ...own }],
    expected: { state: "marked", value: "old" },
  },
  {
    name: "[markDeletion] of a posted document after a foreign change",
    given: "posted",
    foreign: true,
    batch: [{ ...mark, ...own }],
    expected: { refusal: VERSION },
  },
  {
    name: "[markDeletion] with mark false of a posted document",
    given: "posted",
    batch: [{ ...unmark, ...own }],
    expected: { refusal: invalid("posted") },
  },
  {
    name: "[create, post] under a taken id",
    given: "draft",
    batch: [create, post],
    expected: { refusal: { code: "command.conflict", reason: "exists" } },
  },

  // Відмова хука проведення відкочує й першу операцію пакета.
  {
    name: "[post] the hook refuses",
    given: "draft",
    hookRefuses: true,
    batch: [{ ...post, ...own }],
    expected: { refusal: SHORTAGE },
  },
  {
    name: "[update, post] of a draft the hook refuses",
    given: "draft",
    hookRefuses: true,
    batch: [update, post],
    expected: { refusal: SHORTAGE },
  },
  {
    name: "[update, post] of a posted document the hook refuses",
    given: "posted",
    hookRefuses: true,
    batch: [update, post],
    expected: { refusal: SHORTAGE },
  },
  {
    name: "[create, post] the hook refuses",
    given: "absent",
    hookRefuses: true,
    batch: [create, post],
    expected: { refusal: SHORTAGE },
  },
  {
    name: "[unpost, markDeletion] the hook refuses",
    given: "posted",
    hookRefuses: true,
    batch: [unpost, mark],
    expected: { refusal: SHORTAGE },
  },

  {
    name: "[markDeletion] of a posted document the hook refuses",
    given: "posted",
    hookRefuses: true,
    batch: [{ ...mark, ...own }],
    expected: { refusal: SHORTAGE },
  },

  {
    name: "[update] of a posted document the hook refuses",
    given: "posted",
    hookRefuses: true,
    batch: [update],
    expected: { refusal: SHORTAGE },
  },

  // Ланцюг версій пакета.
  {
    name: "[post] without a version",
    given: "draft",
    batch: [post],
    expected: { refusal: NO_CHAIN },
  },
  {
    name: "[update, post] with the version only in the second operation",
    given: "draft",
    batch: [{ action: "update" }, { ...post, ...own }],
    expected: { refusal: NO_CHAIN },
  },
  {
    name: "[update, post] with the client's version in both operations",
    given: "draft",
    batch: [update, { ...post, ...own }],
    expected: { refusal: VERSION },
  },
  {
    // Поля звірено, а версію — ні, тож успадкувати її `post` не може.
    name: "[update, post] when the update is judged by its base",
    given: "draft",
    batch: [{ ...update, base: "old" }, post],
    expected: { refusal: NO_CHAIN },
  },
  {
    name: "[create, update] when the update has a base and no version",
    given: "absent",
    batch: [create, { action: "update", base: "new" }],
    expected: { refusal: NO_CHAIN },
  },

  // Епоху версій судять після операцій і лише за власною версією.
  {
    name: "[update, post] of another version epoch",
    given: "draft",
    otherEpoch: true,
    batch: [update, post],
    expected: { refusal: VERSION },
  },
  {
    name: "[post] of a posted document in another version epoch",
    given: "posted",
    otherEpoch: true,
    batch: [{ ...post, ...own }],
    expected: { refusal: invalid("posted") },
  },
  {
    name: "[create, post] of another version epoch has no version to judge",
    given: "absent",
    otherEpoch: true,
    batch: [create, post],
    expected: { state: "posted", value: "new" },
  },
]

/** A well-formed row version epoch no database has. */
export const OTHER_EPOCH = "e".repeat(64)

/** The stored document, read past the command under test. */
export interface StoredDocument {
  readonly state: Exclude<DocumentState, "absent">
  readonly value: FieldValue
  readonly version: number
}

/** The server under test: the fake or the real one. */
export interface ScenarioStand {
  /** Makes a document in the state, its field `old`; returns its id. */
  prepare(state: DocumentState): Promise<string>
  /** Another user writes `foreign` to the field, the state stays. */
  changeByOther(id: string): Promise<void>
  read(id: string): Promise<StoredDocument | undefined>
  /** Runs the batch over the document; the field of a write is `new`. */
  run(
    id: string,
    batch: readonly ScenarioStep[],
    options: {
      version: number | undefined
      hookRefuses: boolean
      versionEpoch: string | undefined
    }
  ): Promise<
    | {
        readonly ok: true
        readonly operations: readonly {
          readonly previousVersion: number | null
          readonly writtenVersion: number | null
          /** The row of the answer: the client writes the last one to its store. */
          readonly row: StoredDocument
        }[]
      }
    | { readonly ok: false; readonly error: CommandError }
  >
}

/**
 * Runs one scenario and judges its outcome. Versions are compared by relation:
 * the numbers of the fake's clock and of the database sequence differ.
 */
export async function judgeScenario(
  stand: ScenarioStand,
  { given, foreign, hookRefuses, otherEpoch, batch, expected }: RunScenario
): Promise<void> {
  const id = await stand.prepare(given)
  const seen = await stand.read(id)
  // Стан досягнуто: інакше відмова доводила б щось інше.
  expect(seen?.state ?? "absent").toBe(given)
  if (seen !== undefined) expect(seen.value).toBe("old")
  if (foreign) await stand.changeByOther(id)
  const before = await stand.read(id)
  if (foreign) {
    expect(before).toMatchObject({ state: given, value: "foreign" })
    expect(before!.version).toBeGreaterThan(seen!.version)
  }

  const outcome = await stand.run(id, batch, {
    version: seen?.version,
    hookRefuses: hookRefuses === true,
    versionEpoch: otherEpoch ? OTHER_EPOCH : undefined,
  })
  const after = await stand.read(id)

  if ("refusal" in expected) {
    expect(outcome).toMatchObject({
      ok: false,
      error: { ...expected.refusal, fate: "not_applied" },
    })
    // Жодна операція не лишає сліду: ні стану, ні введеного, ні версії.
    expect(after).toEqual(before)
    return
  }
  if (!outcome.ok) expect.fail(`refused: ${JSON.stringify(outcome.error)}`)
  expect(after).toMatchObject(expected)
  expect(outcome.operations).toHaveLength(batch.length)
  let previous = before?.version ?? null
  for (const op of outcome.operations) {
    expect(op.previousVersion).toBe(previous)
    expect(op.writtenVersion).toBeGreaterThan(previous ?? 0)
    expect(op.row.version).toBe(op.writtenVersion)
    previous = op.writtenVersion
  }
  expect(outcome.operations.at(-1)!.row).toEqual(after)
}
