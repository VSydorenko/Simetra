import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { MetadataRef, Operation } from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import {
  ROLE_FILE,
  grant,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { kernelCall } from "../../../simetra/test/db/register-write.support"
import { claimsFor, commandAs } from "../../../simetra/test/support"
import { heldPostingTarget } from "./posting-runtime.support"
import { commandRefusal, seedMember, sessionOf } from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Період «секунда» (`docs/architecture/registers.md`): той самий момент кладуть в
 * однаковий період рухи документа й ядро `<регістр>_write`, зріз усередині
 * секунди бачить її запис, а зайнятий ключ підлеглого регістра відмовляє з
 * назвою регістра. DB, бо обрізання, `UNIQUE` і зріз виконує Postgres.
 */

const QUOTE: MetadataRef = { kind: "Document", name: "Quote" }
const DOC_RATES: MetadataRef = { kind: "InformationRegister", name: "DocRates" }
const SPOT_RATES = { kind: "InformationRegister", name: "SpotRates" } as const
const WRITER = uuid(99301)

const field = (n: number, name: string) => ({
  id: uuid(n),
  name,
  physicalName: name,
  type: "Integer",
})

const layer = (): Layer => {
  const register = (n: number, name: string, table: string, rest = {}) => ({
    [`information-registers/${name}/${name}.meta.json`]: {
      id: uuid(n),
      kind: "InformationRegister",
      name,
      physicalName: table,
      kindLabel: table,
      scope: "org",
      periodicity: "Second",
      dimensions: [field(n + 1, "item")],
      resources: [field(n + 2, "amount")],
      ...rest,
    },
  })
  return {
    ...register(99310, SPOT_RATES.name, "spot_rates"),
    ...register(99320, DOC_RATES.name, "doc_rates", {
      writeMode: "RecorderSubordinate",
      recorderTypes: [QUOTE],
    }),
    "documents/Quote/Quote.meta.json": {
      id: uuid(99330),
      kind: "Document",
      name: "Quote",
      physicalName: "quote",
      kindLabel: "quote",
      scope: "org",
      numbering: { autonumber: false },
      attributes: [field(99331, "item"), field(99332, "amount")],
      registerMovements: [DOC_RATES],
      posting: {
        movements: [
          {
            register: DOC_RATES,
            source: "document",
            fields: { item: "doc.item", amount: "doc.amount" },
          },
        ],
      },
    },
    [ROLE_FILE("QuoteWriter")]: role(
      WRITER,
      "QuoteWriter",
      { scopeKind: "org" },
      {
        grants: [
          grant([QUOTE], ["read", "create", "update", "post", "unpost"], "any"),
          grant([SPOT_RATES], ["read", "append", "write"], "any"),
        ],
      }
    ),
  }
}

const target = heldPostingTarget(layer())
let url = ""
const login = heldLogin(() => url, "register_second")
let env: Env
let commands: CommandRuntime
let user = ""

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  user = (await seedMember(env.owner, [env.users.org!], [WRITER])).user
  commands = await runtime(env, fromPgPool(env.direct), { objectModules: {} })
}, 120_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

const post = (item: number | null, date: string) => {
  const id = randomUUID()
  return commands.run(sessionOf(user), [
    {
      action: "create",
      object: QUOTE,
      id,
      values: { org: env.users.org, date, item, amount: 1 },
    },
    { action: "post", object: QUOTE, id },
  ] as Operation[])
}

const periods = async (item: number) =>
  (
    await env.owner.query<{ period: Date }>(
      "SELECT period FROM public.doc_rates WHERE item = $1 ORDER BY period",
      [item]
    )
  ).rows.map((r) => r.period.toISOString())

it("the movements and the write kernel keep the same second", async () => {
  await post(1, "2026-03-05T10:00:07.900Z")
  // Два документи одного дня — два записи: періодичність дрібніша за день
  await post(1, "2026-03-05T10:00:08.100Z")
  expect(await periods(1)).toEqual([
    "2026-03-05T10:00:07.000Z",
    "2026-03-05T10:00:08.000Z",
  ])

  const { context, sql, params } = kernelCall({
    table: "spot_rates",
    mode: "merge",
    filter: { org_id: env.users.org },
    records: ["2026-03-05T10:00:07.900Z", "2026-03-05T10:00:08.100Z"].map(
      (period) => ({ item: 1, period, amount: 1 })
    ),
  })
  await env.owner.query("BEGIN")
  try {
    const written = await commandAs(
      env.owner,
      claimsFor("user", user),
      context,
      sql,
      {
        params,
        after: "SELECT period FROM public.spot_rates ORDER BY period",
      }
    )
    expect(written).toMatchObject({
      after: [
        { period: new Date("2026-03-05T10:00:07.000Z") },
        { period: new Date("2026-03-05T10:00:08.000Z") },
      ],
    })
  } finally {
    await env.owner.query("ROLLBACK")
  }
})

it("the slice at a moment inside the second sees its record", async () => {
  await env.owner.query(
    `INSERT INTO public.spot_rates (org_id, item, period, amount) VALUES
       ($1, 2, '2026-03-05T10:00:07Z', 7), ($1, 2, '2026-03-05T10:00:08Z', 8)`,
    [env.users.org]
  )
  const amountAt = async (at: string) => {
    const { rows } = (await commands.read(sessionOf(user), {
      register: SPOT_RATES,
      source: { virtualTable: "sliceLast", at },
      where: { attribute: "item", op: "eq", value: 2 },
      limit: 10,
    } as never)) as unknown as { rows: { amount: number }[] }
    return rows.map((r) => r.amount)
  }
  expect(await amountAt("2026-03-05T10:00:06.999Z")).toEqual([])
  expect(await amountAt("2026-03-05T10:00:07.000Z")).toEqual([7])
  expect(await amountAt("2026-03-05T10:00:07.999Z")).toEqual([7])
  expect(await amountAt("2026-03-05T10:00:08.500Z")).toEqual([8])
})

describe("a record key another document holds", () => {
  it.each([3, null])(
    "dimension %s: the refusal names the register and the fields, without values",
    async (item) => {
      await post(item, "2026-03-06T10:00:07.100Z")
      const error = await commandRefusal(post(item, "2026-03-06T10:00:07.900Z"))
      expect(error).toMatchObject({
        code: "command.constraint",
        kind: "unique",
        reason: "register.record-key-taken",
        object: DOC_RATES,
        attributes: ["org", "item", "period"],
      })
      expect(JSON.stringify(error)).not.toMatch(/2026-03-06|10:00:07/)
      // Відмову назвав `UNIQUE`, а не щось раніше: другого документа немає
      const { rows } = await env.owner.query(
        "SELECT count(*)::int AS n FROM public.quote WHERE item IS NOT DISTINCT FROM $1",
        [item]
      )
      expect(rows).toEqual([{ n: 1 }])
    }
  )
})
