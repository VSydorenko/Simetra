import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, it } from "vitest"
import {
  CommandFailure,
  type MetadataRef,
  type ObjectModule,
  type Operation,
} from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import {
  RUN_SCENARIOS,
  judgeScenario,
  type FieldValue,
  type ScenarioStand,
  type ScenarioStep,
  type StoredDocument,
} from "../../../simetra/test/run-scenarios"
import { heldPostingTarget } from "./posting-runtime.support"
import { sessionOf } from "./support/db"
import {
  heldLogin,
  objectOf,
  runtime,
  type Env,
} from "./tenant-creation.support"

/**
 * Другий виконавець спільної таблиці сценаріїв `run` — справжній T3 над базою
 * (перший — фейк сервера T4, `fake-source.test.ts`). DB, бо вердикт виносять
 * ядра проведення, замки й відкат транзакції.
 */

const REPORT: MetadataRef = { kind: "Document", name: "TaskReport" }
const DATES: Readonly<Record<FieldValue, string>> = {
  old: "2031-01-01T00:00:00.000Z",
  new: "2031-02-02T00:00:00.000Z",
  foreign: "2031-03-03T00:00:00.000Z",
}

const target = heldPostingTarget()
let url = ""
const login = heldLogin(() => url, "posting_scenarios")
let env: Env
let plain: CommandRuntime
let refusing: CommandRuntime

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  const refuse: ObjectModule<object>["posting"] = async ({ ctx }) =>
    ctx.reject("shortage", {
      shortage: {
        register: { kind: "AccumulationRegister", name: "TaskHours" },
        resource: "hours",
        // Ключ нестачі — рівно колонки ключа `balance`; іншого T3 не пропустить.
        key: { org: env.users.org, region: null, grade: null },
      },
    })
  plain = await runtime(env, fromPgPool(env.direct), { objectModules: {} })
  refusing = await runtime(env, fromPgPool(env.direct), {
    objectModules: {
      "Document.TaskReport": { posting: refuse, undoPosting: refuse },
    },
  })
}, 120_000)
// Роль входу — раніше за ціль: її прибирання відкликає `CONNECT` на базі цілі
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

// `create` дає роль `w`; решту дій, зокрема `unpost` і позначку, — `c`.
const actor = (batch: readonly { action: string }[]) =>
  sessionOf(env.users[batch[0]!.action === "create" ? "w" : "c"]!)

const operation = (
  id: string,
  { action, own, base, mark }: ScenarioStep,
  version: number | undefined,
  value: FieldValue
) =>
  ({
    action,
    object: REPORT,
    id,
    ...(own && version !== undefined ? { expectedVersion: version } : {}),
    ...(action === "create"
      ? { values: { org: env.users.org, date: DATES[value] } }
      : action === "update"
        ? {
            values: { date: DATES[value] },
            ...(base === undefined
              ? {}
              : { expectedValues: { date: DATES[base] } }),
          }
        : {}),
    ...(mark === undefined ? {} : { mark }),
  }) as Operation

const documentOf = (row: {
  posted: unknown
  marked: unknown
  date: unknown
  version: unknown
}): StoredDocument => {
  const date = new Date(row.date as string | Date).toISOString()
  const value = (Object.keys(DATES) as FieldValue[]).find(
    (v) => DATES[v] === date
  )
  if (value === undefined) throw new Error(`fixture: unknown date ${date}`)
  return {
    state: row.posted ? "posted" : row.marked ? "marked" : "draft",
    value,
    version: Number(row.version),
  }
}

const stand: ScenarioStand = {
  async prepare(state) {
    const id = randomUUID()
    if (state === "absent") return id
    const create = [operation(id, { action: "create" }, undefined, "old")]
    await plain.run(actor(create), create)
    if (state === "draft") return id
    const step: ScenarioStep =
      state === "posted"
        ? { action: "post", own: true }
        : { action: "markDeletion", own: true, mark: true }
    const { version } = (await stand.read(id))!
    const next = [operation(id, step, version, "old")]
    await plain.run(actor(next), next)
    return id
  },
  async changeByOther(id) {
    const { state, version } = (await stand.read(id))!
    const batch: ScenarioStep[] = [{ action: "update", own: true }]
    if (state === "posted") batch.push({ action: "post" })
    await plain.run(
      actor(batch),
      batch.map((step) => operation(id, step, version, "foreign"))
    )
  },
  // Читання власника — повз рантайм, чию відповідь судить таблиця.
  async read(id) {
    const { versionColumn } = objectOf(env, REPORT)
    const { rows } = await env.owner.query<{
      posted: boolean
      marked: boolean
      date: Date
      version: string
    }>(
      `SELECT posted, deletion_mark AS marked, date, ${versionColumn}::text AS version FROM public.task_report WHERE id = $1`,
      [id]
    )
    return rows[0] && documentOf(rows[0])
  },
  async run(id, batch, { version, hookRefuses, versionEpoch }) {
    try {
      const { operations } = await (hookRefuses ? refusing : plain).run(
        actor(batch),
        batch.map((step) => operation(id, step, version, "new")),
        versionEpoch === undefined ? {} : { versionEpoch }
      )
      const { versionName } = objectOf(env, REPORT)
      return {
        ok: true,
        operations: operations.map((o) => ({
          ...o,
          row: documentOf({
            posted: o.row!.posted,
            marked: o.row!.deletionMark,
            date: o.row!.date,
            version: o.row![versionName],
          }),
        })),
      }
    } catch (error) {
      if (error instanceof CommandFailure)
        return { ok: false, error: error.error }
      throw error
    }
  },
}

describe("the real server: the shared scenarios of posting batches", () => {
  it.each(RUN_SCENARIOS)("$name", (scenario) => judgeScenario(stand, scenario))
})
