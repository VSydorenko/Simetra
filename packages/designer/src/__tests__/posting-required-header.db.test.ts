import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { CommandFailure, type Operation } from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import {
  grant,
  objects,
  ROLE_FILE,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import {
  ENTRY,
  LEDGER,
  LEDGER_TABLE,
  heldPostingTarget,
} from "./posting-runtime.support"
import { sessionOf } from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Порожній обов'язковий реквізит шапки при проведенні (#1180). Людині його
 * називає крок перевірки, а ядро лишається сторожем: DB, бо суперечку «`NOT NULL`
 * ресурсу регістра чи реквізит документа» вирішує порядок операторів ядра `post`
 * у Postgres.
 */
const BILL = { kind: "Document", name: "Bill" } as const

const target = heldPostingTarget({
  "accumulation-registers/LedgerBal/LedgerBal.meta.json": {
    recorderTypes: [ENTRY, BILL],
  },
  "documents/Bill/Bill.meta.json": {
    id: uuid(9970),
    kind: "Document",
    name: "Bill",
    physicalName: "bill",
    kindLabel: "bill",
    scope: "org",
    numbering: { autonumber: false },
    attributes: [
      // Рух бере його в ресурс
      {
        id: uuid(9971),
        name: "amount",
        physicalName: "amount",
        type: "Numeric",
        precision: 12,
        scale: 4,
        required: true,
      },
      // Рух його не бере
      {
        id: uuid(9972),
        name: "reason",
        physicalName: "reason",
        type: "String",
        length: 50,
        required: true,
      },
    ],
    registerMovements: [LEDGER],
    posting: {
      movements: [
        {
          register: LEDGER,
          source: "document",
          movementType: "Receipt",
          fields: { money: "doc.amount", count: "1" },
        },
      ],
    },
  },
  [ROLE_FILE("EntryWriter")]: {
    grants: [
      grant(
        objects(["Document", "Entry"], ["Document", "Bill"]),
        ["read", "create", "update", "post"],
        "any"
      ),
    ],
  },
})
let url = ""
const login = heldLogin(() => url, "posting_required_header")
let env: Env
let commands: CommandRuntime

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  commands = await runtime(env, fromPgPool(env.direct), { objectModules: {} })
}, 120_000)
// Роль входу — раніше за ціль: її прибирання відкликає `CONNECT` на базі цілі
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

/** Зберігає чернетку й проводить її окремою командою; повертає відмову. */
async function post(id: string, values: Record<string, unknown>) {
  const as = sessionOf(env.users.w!)
  await commands.run(as, {
    action: "create",
    object: BILL,
    id,
    values: { org: env.users.org, date: new Date().toISOString(), ...values },
  } as Operation)
  const { rows } = await env.owner.query<{ version: number }>(
    "SELECT version::int FROM public.bill WHERE id = $1",
    [id]
  )
  return commands
    .run(as, {
      action: "post",
      object: BILL,
      id,
      expectedVersion: rows[0]!.version,
    })
    .then(
      () => undefined,
      (error: unknown) => {
        if (error instanceof CommandFailure) return error.error
        throw error
      }
    )
}

const stateOf = async (id: string) =>
  (
    await env.owner.query(
      `SELECT d.posted, (SELECT count(*)::int FROM public.${LEDGER_TABLE} m WHERE m.recorder_id = d.id) AS movements FROM public.bill d WHERE d.id = $1`,
      [id]
    )
  ).rows[0]

describe("post of a draft with an empty required attribute of the header (#1180)", () => {
  it.each([
    ["amount", "taken by a movement into a resource", { reason: "r" }],
    ["reason", "blank, no movement takes it", { amount: "5", reason: " " }],
  ])("%s, %s: the refusal names it", async (path, _why, values) => {
    const id = randomUUID()
    expect(await post(id, values)).toEqual({
      code: "command.rejected",
      reason: "fill.required-on-post",
      problems: [{ code: "fill.required-on-post", path }],
      operation: "post",
      object: BILL,
      fate: "not_applied",
    })
    expect(await stateOf(id)).toEqual({ posted: false, movements: 0 })
  })

  it("the filled one is posted", async () => {
    const id = randomUUID()
    expect(await post(id, { amount: "5", reason: "r" })).toBeUndefined()
    expect(await stateOf(id)).toEqual({ posted: true, movements: 1 })
  })
})
