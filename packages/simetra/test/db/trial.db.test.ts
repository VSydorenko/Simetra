import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog } from "simetra/compiler"
import {
  CommandFailure,
  quoteIdent,
  type DiagnosticRecord,
  type RuntimeCatalog,
  type SessionClaims,
} from "simetra/model"
import { compileWithCodeNames } from "../../src/compiler/__tests__/fixtures/name-scope"
import {
  TICKET_TABLE,
  commandCoreLayer,
  policyDomain,
  ticketTree,
  unmarkedOrgScope,
  withSql,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import { callLimit } from "../../src/server/call-limit"
import { inCall } from "../../src/server/call-scope"
import {
  inTransaction,
  valueOrThrow,
  type TransactionHandle,
} from "../../src/server/db-transaction"
import { fromPgPool } from "../../src/server/port"
import {
  claimsText,
  runTrial,
  type RuntimeState,
} from "../../src/server/transaction"
import { claimsFor } from "./connection"
import { deploy, profileLayer, seedCommandCore, type Seed } from "./rights-seed"
import { taggedModelDatabase } from "./tagged-model-database"

/**
 * Режим `trial` на справжньому Postgres. Рівень DB, бо лише база вирішує, чи
 * дійде `NOTIFY` відкоченої транзакції, що саме відмовляє `READ ONLY` і чи
 * працює допуск у знімку `REPEATABLE READ`. База тегована: оболонка відкриває
 * власні з'єднання, тож модель і засів закомічені.
 */

const db = taggedModelDatabase("trial")
const CHANNEL = "trial_probe"
const NOTIFY = (payload: string) => ({
  text: `SELECT pg_catalog.pg_notify('${CHANNEL}', $1)`,
  params: [payload],
})

const ids: Seed = {}
let catalog: RuntimeCatalog
let pool: pg.Pool
let records: DiagnosticRecord[]

const state = () =>
  ({
    database: fromPgPool(pool),
    catalog,
    budgetMs: 60_000,
    trialBudgetMs: 5_000,
    trialLimit: callLimit(4),
    lockTimeoutMs: 5_000,
    maxAttempts: 1,
  }) as unknown as RuntimeState

const session = (user: string) =>
  claimsFor("user", ids[user]!) as unknown as SessionClaims

function trial<T>(
  user: string,
  body: (tx: TransactionHandle) => Promise<T>
): Promise<T> {
  records = []
  return inCall(
    (batch) => void records.push(...batch),
    () => runTrial(state(), claimsText(session(user), "schema"), body)
  )
}

const refusal = (work: Promise<unknown>) =>
  work.then(
    () => "no refusal",
    (error: unknown) => {
      if (error instanceof CommandFailure) return error.error
      throw error
    }
  )

beforeAll(async () => {
  const scope = unmarkedOrgScope()
  const { diagnostics, model } = await compileWithCodeNames(
    withSql(
      policyDomain(
        writeRoles(),
        commandCoreLayer(),
        ticketTree(),
        scope.layer,
        profileLayer()
      ),
      scope
    )
  )
  expect(diagnostics).toEqual([])
  catalog = buildRuntimeCatalog(model!)
  await db.create()
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    await deploy(client, model!)
    Object.assign(ids, await seedCommandCore(client))
    await client.query("COMMIT")
  } finally {
    await client.end()
  }
  pool = db.pool()
}, 180_000)

afterAll(async () => {
  await pool?.end()
  await db.drop()
}, 60_000)

describe("a trial transaction on Postgres", () => {
  /** Допуск через `<t>_admit` першим оператором тіла. */
  const admit = (action: string, id: string | null, scope: string | null) => ({
    text: `SELECT public.${TICKET_TABLE}_admit($1, $2, $3)::text AS result`,
    params: [action, id, scope],
  })

  it("admits the person with the right in one read-only snapshot without a command context", async () => {
    const seen = await trial("tw", async (tx) => {
      const created = await tx.send(admit("create", null, ids.A!))
      const updated = await tx.send(admit("update", ids.K1!, null))
      const { rows } = await tx.send({
        text:
          "SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only, " +
          "COALESCE(current_setting('simetra.command', true), '') AS context, current_user::text AS role",
        params: [],
      })
      return { created: created.rows, updated: updated.rows, facts: rows[0] }
    })
    expect(seen).toEqual({
      created: [{ result: "" }],
      updated: [{ result: "" }],
      facts: {
        isolation: "repeatable read",
        read_only: "on",
        context: "",
        role: "simetra_command",
      },
    })
  })

  it.each<[string, string, () => ReturnType<typeof admit>]>([
    ["create in a foreign scope", "tw", () => admit("create", null, ids.B!)],
    ["create by a reader", "rd", () => admit("create", null, ids.A!)],
    ["update of a foreign row", "tw", () => admit("update", ids.KB!, null)],
    ["update of no row", "tw", () => admit("update", randomUUID(), null)],
  ])("refuses the same way without the right: %s", async (_, user, call) => {
    let after = false
    expect(
      await refusal(
        trial(user, async (tx) => {
          await tx.send(call())
          after = true
        })
      )
    ).toEqual({ code: "command.forbidden", reason: "no-right" })
    expect(after).toBe(false)
  })

  it("the clock of the attempt is the time of the transaction", async () => {
    const [now, stamp] = await trial("tw", async (tx) => {
      const { rows } = await tx.send({
        text: `SELECT ($1::timestamptz = pg_catalog.transaction_timestamp())::text AS same`,
        params: [tx.now!],
      })
      return [tx.now, rows[0]!.same]
    })
    expect(now).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/)
    expect(stamp).toBe("true")
  })

  // `READ ONLY` не забороняє `NOTIFY`: слухача береже лише відкат.
  it("a notification of the body reaches no listener", async () => {
    const listener = await db.connect()
    try {
      const heard: string[] = []
      const control = new Promise<void>((resolve) =>
        listener.on("notification", ({ payload }) => {
          heard.push(payload!)
          if (payload === "written") resolve()
        })
      )
      await listener.query(`LISTEN ${quoteIdent(CHANNEL)}`)
      expect(
        await trial("tw", async (tx) => {
          await tx.send(NOTIFY("tried"))
          return "value"
        })
      ).toBe("value")
      // Опора: той самий оператор у режимі запису доходить, і сповіщення
      // приходять у порядку комітів.
      await inCall(
        () => undefined,
        () =>
          inTransaction(
            state(),
            "write",
            { claims: claimsText(session("tw"), "schema"), role: "command" },
            (tx) => tx.send(NOTIFY("written"))
          ).then(valueOrThrow)
      )
      await control
      expect(heard).toEqual(["written"])
    } finally {
      await listener.end()
    }
  })

  it("a write past ctx is refused by READ ONLY, also when the body catches it", async () => {
    const error = await refusal(
      trial("tw", async (tx) => {
        await tx
          .send({ text: `DELETE FROM public.${TICKET_TABLE}`, params: [] })
          .catch(() => undefined)
        return "value"
      })
    )
    expect(error).toEqual({ code: "command.internal" })
    expect(
      records
        .filter((r) => r.event.name === "runtime.database-error")
        .map((r) => r.event.database?.sqlstate)
    ).toEqual(["25006"])
  })
})
