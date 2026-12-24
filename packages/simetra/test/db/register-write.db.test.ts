import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { COMMAND_CORE_ERRORS } from "simetra/model"
import { SUBJECT_PRICE_TABLE } from "../../src/compiler/__tests__/fixtures/rights"
import { REGISTER_WRITE_LOCK_SPACE } from "../../src/compiler/register-write-units"
import { asStackSuperuser, type Refusal } from "./connection"
import { deploy, describeTransaction, insert, type Seed } from "./rights-seed"
import {
  registerWriteModel,
  seedRegisterWrite,
  writeAs,
  type WriteCall,
} from "./register-write.support"

/**
 * Ядро `<регістр>_write` на справжньому Postgres (спека запису регістра §5.4,
 * §5.6): що бачить читання під RLS ролі команд, як рівняє ключі база і яку
 * відмову дістає той, хто запису не бачить, — вирішує Postgres. Поля
 * застосунку повторюють імена з тіл функцій (`compileWithCodeNames`).
 */

const E = COMMAND_CORE_ERRORS
const INVALID = (detail: string): Refusal => ({
  code: "22023",
  message: "command.invalid",
  detail,
})
/** Відмова самого ядра: політика дала б той самий код з іншим текстом. */
const NO_RIGHT: Refusal = {
  code: "42501",
  message: "command.forbidden",
  detail: "no-right",
}
const CONFLICT: Refusal = {
  code: "P0001",
  message: "command.conflict",
  detail: "fields",
}
const CONTEXT: Refusal = {
  code: E.context.errcode,
  message: E.context.message,
  detail: E.context.detail,
}
const DONE = { rows: [{ [`${SUBJECT_PRICE_TABLE}_write`]: "" }] }

/** Один день у Києві; у UTC `EARLY` — ще попередній. */
const DAY = "2031-01-01T22:00:00Z"
const EARLY = "2031-01-01T23:00:00Z"
const LATE = "2031-01-02T21:00:00Z"
/** Наступний день у Києві, але в UTC — той самий, що `LATE`. */
const NEXT = "2031-01-02T22:30:00Z"
const FREE = "2033-05-05T10:00:00Z"

type Node = Record<string, unknown> & { Plans?: Node[] }
const nodesOf = (node: Node): Node[] => [
  node,
  ...(node.Plans ?? []).flatMap(nodesOf),
]

describe("record set kernel", () => {
  const tx = describeTransaction()
  let ids: Seed = {}
  let model: CompiledModel
  /** Усі ресурси й реквізити, порожні: заміна з `expected` називає кожен. */
  let blank: Record<string, null> = {}

  beforeAll(async () => {
    model = await registerWriteModel()
    const client = await tx.open()
    await deploy(client, model)
    ids = await seedRegisterWrite(client)
    const table = model.physical.tables.find(
      (t) => t.name === SUBJECT_PRICE_TABLE
    )!
    const key = new Set(
      model.contracts.registers.find(
        (r) => r.movements.name === SUBJECT_PRICE_TABLE
      )!.recordKey
    )
    blank = Object.fromEntries(
      table.columns.filter((c) => !key.has(c.name)).map((c) => [c.name, null])
    )
    // Один день: A має записи r1, r2 і без регіону, B — без регіону.
    for (const row of [
      {
        org_id: ids.A,
        region_id: ids.r1,
        price: 10,
        comment: "one",
        project_id: ids.PA,
      },
      {
        org_id: ids.A,
        region_id: ids.r2,
        price: 20,
        about_type: "project",
        about_id: ids.PA,
      },
      { org_id: ids.A, price: 5 },
      { org_id: ids.B, price: 50 },
    ])
      await insert(client, SUBJECT_PRICE_TABLE, { ...row, period: DAY })
  }, 120_000)
  afterAll(() => tx.close())

  type Case = [
    name: string,
    user: string,
    call: () => WriteCall,
    outcome: Refusal | typeof DONE,
  ]
  const check = async (
    user: string,
    call: () => WriteCall,
    outcome: Refusal | typeof DONE
  ) => expect(await writeAs(tx.client(), ids[user]!, call())).toEqual(outcome)

  const a = (rest: Record<string, unknown> = {}) => ({
    org_id: ids.A,
    ...rest,
  })
  const merge = (records: unknown, expected?: unknown): WriteCall => ({
    filter: a(),
    records,
    expected,
    mode: "merge",
  })
  const keep = (records: unknown): WriteCall => ({
    filter: a(),
    records,
    mode: "keepExisting",
  })
  const replace = (
    filter: Record<string, unknown>,
    records: unknown = [],
    expected?: unknown
  ): WriteCall => ({ filter: a(filter), records, expected, mode: "replace" })
  /** Запис r1 таким, як у базі. */
  const one = () => ({
    ...blank,
    price: "10",
    comment: "one",
    project_id: ids.PA,
  })

  describe("the command context", () => {
    it.each<Case>([
      [
        "append does not open merge",
        "w",
        () => ({ ...merge([]), context: { action: "append" } }),
        CONTEXT,
      ],
      [
        "write does not open keepExisting",
        "w",
        () => ({ ...keep([]), context: { action: "write" } }),
        CONTEXT,
      ],
      [
        "another register",
        "w",
        () => ({ ...merge([]), context: { object: "member_region" } }),
        CONTEXT,
      ],
      [
        "a root other than the zero one",
        "w",
        () => ({ ...merge([]), context: { root: randomUUID() } }),
        CONTEXT,
      ],
    ])("%s", (_, ...rest) => check(...rest))
  })

  describe("case 8: refusals of the input", () => {
    it.each<Case>([
      ["no mode", "w", () => ({ ...merge([]), mode: null }), INVALID("mode")],
      [
        "filter is not an object",
        "w",
        () => ({ ...merge([]), filter: [] }),
        INVALID("filter"),
      ],
      [
        "filter without the scope",
        "w",
        () => ({ ...merge([]), filter: {} }),
        INVALID("filter.org_id"),
      ],
      [
        "a field in filter",
        "w",
        () => replace({ price: 1 }),
        INVALID("filter.price"),
      ],
      [
        "a wrong type in filter",
        "w",
        () => replace({ region_id: "x" }),
        INVALID("filter.region_id"),
      ],
      ["records is not an array", "w", () => merge({}), INVALID("records")],
      [
        "a record is not an object",
        "w",
        () => merge([1]),
        INVALID("records.0"),
      ],
      [
        "a wrong type in the second record",
        "w",
        () => merge([{ period: DAY }, { period: NEXT, price: "x" }]),
        INVALID("records.1.price"),
      ],
      [
        "an unknown column",
        "w",
        () => merge([{ period: DAY, nope: 1 }]),
        INVALID("records.0.nope"),
      ],
      [
        "a record repeats a key of filter",
        "w",
        () => replace({ region_id: ids.r1 }, [{ region_id: ids.r2 }]),
        INVALID("records.0.region_id"),
      ],
      [
        "a record names another scope",
        "w",
        () => merge([{ org_id: ids.B, period: DAY }]),
        INVALID("records.0.org_id"),
      ],
      ...(["merge", "keepExisting", "replace"] as const).map((mode): Case => [
        `${mode}: one day of the project time zone is one key`,
        "w",
        () => ({
          filter: a(),
          records: [{ period: EARLY }, { period: LATE }],
          mode,
        }),
        INVALID("records.1"),
      ]),
      [
        "two days of the project time zone are two keys",
        "w",
        () => merge([{ period: LATE }, { period: NEXT }]),
        DONE,
      ],
      [
        "keepExisting takes no expected",
        "w",
        () => ({ ...keep([{ period: FREE }]), expected: [] }),
        INVALID("expected"),
      ],
      [
        "expected is not an array",
        "w",
        () => merge([], {}),
        INVALID("expected"),
      ],
      [
        "expected repeats a key",
        "w",
        () => merge([{ period: EARLY }], [{ period: EARLY }, { period: LATE }]),
        INVALID("expected.1"),
      ],
      [
        "merge: expected names a key outside records",
        "w",
        () => merge([{ period: EARLY }], [{ period: EARLY }, { period: FREE }]),
        INVALID("expected.1"),
      ],
      [
        "expected misses a field the record changes",
        "w",
        () =>
          merge(
            [{ period: EARLY, price: 1, comment: "x" }],
            [{ period: LATE, price: 5 }]
          ),
        INVALID("expected.0.comment"),
      ],
    ])("%s", (_, ...rest) => check(...rest))
  })

  describe("rights over every record", () => {
    it("the seed holds what the cases rely on", async () => {
      const { rows } = await tx
        .client()
        .query(
          `SELECT s.org_id = $1 AS a, s.region_id, s.price::text FROM public.${SUBJECT_PRICE_TABLE} s ORDER BY s.price`,
          [ids.A]
        )
      expect(rows).toEqual([
        { a: true, region_id: null, price: "5.00" },
        { a: true, region_id: ids.r1, price: "10.00" },
        { a: true, region_id: ids.r2, price: "20.00" },
        { a: false, region_id: null, price: "50.00" },
      ])
    })

    it.each<Case>([
      [
        "case 10: the set holds a visible record outside write",
        "n",
        () => replace({ period: EARLY }),
        NO_RIGHT,
      ],
      [
        "case 11: write over the old key only",
        "n",
        () => merge([{ region_id: ids.r2, period: FREE }]),
        NO_RIGHT,
      ],
      [
        "case 11: write over the new key only",
        "n",
        () => replace({ region_id: ids.r2 }),
        NO_RIGHT,
      ],
      [
        "case 11: write over both keys, the old one",
        "n",
        () => replace({ region_id: ids.r1 }),
        DONE,
      ],
      [
        "case 11: write over both keys, the new one",
        "n",
        () => merge([{ region_id: ids.r1, period: FREE }]),
        DONE,
      ],
      [
        "case 20: an invisible record of the set is not reported",
        "b",
        () => replace({ period: EARLY }),
        DONE,
      ],
      [
        "case 20: the key of an invisible record",
        "b",
        () => merge([{ region_id: ids.r2, period: EARLY }]),
        NO_RIGHT,
      ],
      [
        "case 20: a free key outside write",
        "b",
        () => merge([{ region_id: ids.r2, period: FREE }]),
        NO_RIGHT,
      ],
      [
        "case 24: write wider than read gives no write",
        "wide",
        () => merge([{ region_id: ids.r2, period: EARLY }]),
        NO_RIGHT,
      ],
      [
        "case 24: the common part of write and read stays",
        "wide",
        () => merge([{ region_id: ids.r1, period: EARLY }]),
        DONE,
      ],
      // Порожній вимір робить предикат обсягу `NULL`, а не `false`.
      [
        "write limited by a dimension: the dimension is empty",
        "n",
        () => merge([{ period: FREE }]),
        NO_RIGHT,
      ],
    ])("%s", (_, ...rest) => check(...rest))

    it.each<Case>([
      [
        "a key with the empty dimension",
        "j",
        () => keep([{ period: FREE }]),
        NO_RIGHT,
      ],
      [
        "a taken key",
        "j",
        () => keep([{ region_id: ids.r1, period: EARLY, price: 1 }]),
        DONE,
      ],
      [
        "a free key",
        "j",
        () => keep([{ region_id: ids.r1, period: FREE, price: 1 }]),
        DONE,
      ],
      [
        "a taken key outside append",
        "j",
        () => keep([{ region_id: ids.r2, period: EARLY }]),
        NO_RIGHT,
      ],
      [
        "a free key outside append",
        "j",
        () => keep([{ region_id: ids.r2, period: FREE }]),
        NO_RIGHT,
      ],
      [
        "merge",
        "j",
        () => merge([{ region_id: ids.r1, period: FREE }]),
        NO_RIGHT,
      ],
      ["an empty merge", "j", () => merge([]), NO_RIGHT],
      ["an empty replace", "j", () => replace({ region_id: ids.r1 }), NO_RIGHT],
    ])("case 12, append only: %s", (_, ...rest) => check(...rest))
  })

  describe("expected", () => {
    it.each<Case>([
      // Той самий ключ без регіону: `w` бачить обидва записи, скоуп судить ядро.
      ...(
        [
          ["A", 5],
          ["B", 50],
        ] as const
      ).map(([org, price]): Case => [
        `case 9: merge in ${org} sees the record of its own tenant`,
        "w",
        () => ({
          ...merge([{ period: EARLY, price: 1 }], [{ period: EARLY, price }]),
          filter: { org_id: ids[org] },
        }),
        DONE,
      ]),
      [
        "expected in another order than records, each with its own fields",
        "w",
        () =>
          merge(
            [
              { region_id: ids.r1, period: EARLY, price: 1 },
              { region_id: ids.r2, period: EARLY, comment: "x" },
            ],
            [
              { region_id: ids.r2, period: EARLY, comment: null },
              { region_id: ids.r1, period: EARLY, price: 10 },
            ]
          ),
        DONE,
      ],
      [
        "case 25: the named field is the same",
        "w",
        () =>
          merge(
            [{ region_id: ids.r1, period: EARLY, price: 1 }],
            [{ region_id: ids.r1, period: LATE, price: "10.0" }]
          ),
        DONE,
      ],
      [
        "case 25: the named field changed",
        "w",
        () =>
          merge(
            [{ region_id: ids.r1, period: EARLY, price: 1 }],
            [{ region_id: ids.r1, period: EARLY, price: 9 }]
          ),
        CONFLICT,
      ],
      [
        "case 25: a named field is empty now",
        "w",
        () =>
          merge(
            [{ region_id: ids.r2, period: EARLY, comment: "x" }],
            [{ region_id: ids.r2, period: EARLY, comment: "two" }]
          ),
        CONFLICT,
      ],
      [
        "case 25: nothing expected over a taken key",
        "w",
        () => merge([{ period: EARLY, price: 1 }], []),
        CONFLICT,
      ],
      [
        "case 25: nothing expected over a free key",
        "w",
        () => merge([{ period: FREE, price: 1 }], []),
        DONE,
      ],
      [
        "case 25: a record expected under a free key",
        "w",
        () => merge([{ period: FREE, price: 1 }], [{ period: FREE, price: 1 }]),
        CONFLICT,
      ],
      [
        "case 26: the whole set as seen",
        "w",
        () => replace({ region_id: ids.r1 }, [], [{ period: EARLY, ...one() }]),
        DONE,
      ],
      [
        "case 26: the set got another record",
        "w",
        () =>
          replace(
            { period: EARLY },
            [{ region_id: ids.r1, price: 1 }],
            [{ region_id: ids.r1, ...one() }]
          ),
        CONFLICT,
      ],
      [
        "case 26: a field of the deleted record changed",
        "w",
        () =>
          replace(
            { region_id: ids.r1 },
            [],
            [{ period: EARLY, ...one(), comment: "seen" }]
          ),
        CONFLICT,
      ],
      [
        "case 26: a deleted record names all its fields",
        "w",
        () =>
          replace(
            { region_id: ids.r1 },
            [],
            [
              Object.fromEntries(
                Object.entries({ period: EARLY, ...one() }).filter(
                  ([name]) => name !== "project_id"
                )
              ),
            ]
          ),
        INVALID("expected.0.project_id"),
      ],
      [
        // B має запис з тим самим ключем без скоупу, і `w` його бачить.
        "case 9: the set of A holds no record of B",
        "w",
        () =>
          replace(
            { region_id: null, period: EARLY },
            [],
            [{ ...blank, price: 5 }]
          ),
        DONE,
      ],
      [
        "case 28: a mismatch in a record the actor may not change",
        "n",
        () =>
          merge(
            [{ region_id: ids.r2, period: EARLY, price: 1 }],
            [{ region_id: ids.r2, period: EARLY, price: 9 }]
          ),
        NO_RIGHT,
      ],
    ])("%s", (_, ...rest) => check(...rest))
  })

  describe("case 17: references", () => {
    it.each<Case>([
      [
        "a missing target",
        "w",
        () =>
          merge([{ period: FREE }, { period: DAY, project_id: randomUUID() }]),
        INVALID("records.1.project_id"),
      ],
      [
        "a dimension with a visible target of another tenant",
        "w",
        () => merge([{ region_id: ids.rB, period: FREE }]),
        INVALID("records.0.region_id"),
      ],
      [
        "a polymorphic dimension with a target of another tenant",
        "w",
        () =>
          merge([
            { subject_type: "project", subject_id: ids.PB, period: FREE },
          ]),
        INVALID("records.0.subject_id"),
      ],
      [
        "a kind outside the allowed ones",
        "w",
        () =>
          merge([{ subject_type: "task", subject_id: ids.PA, period: FREE }]),
        INVALID("records.0.subject_type"),
      ],
      [
        "a visible target of its own tenant",
        "w",
        () => keep([{ period: FREE, project_id: ids.PA }]),
        DONE,
      ],
      // Відповідь не каже, чи ключ зайнятий: складений FK промовчав би саме
      // для зайнятого.
      ...[EARLY, FREE].map((period): Case => [
        `keepExisting, a visible target of another tenant, ${period === FREE ? "a free" : "a taken"} key`,
        "w",
        () => keep([{ region_id: ids.r1, period, project_id: ids.PB }]),
        INVALID("records.0.project_id"),
      ]),
      // `b` проєктів не бачить.
      [
        "merge: the stored invisible target is not judged again",
        "b",
        () => merge([{ region_id: ids.r1, period: EARLY, project_id: ids.PA }]),
        DONE,
      ],
      [
        "merge: the stored target is matched by key, not by position",
        "b",
        () =>
          merge([
            { region_id: ids.r1, period: FREE },
            { region_id: ids.r1, period: EARLY, project_id: ids.PA },
          ]),
        DONE,
      ],
      // У базі r2 має `about` = (project, PA); вхід називає лише половину пари.
      [
        "merge: the id alone takes the stored kind",
        "w",
        () => merge([{ region_id: ids.r2, period: EARLY, about_id: ids.PB }]),
        INVALID("records.0.about_id"),
      ],
      [
        "replace: the id alone takes the stored kind",
        "w",
        () =>
          replace({ period: EARLY }, [{ region_id: ids.r2, about_id: ids.PB }]),
        INVALID("records.0.about_id"),
      ],
      [
        "merge: the kind alone takes the stored id",
        "w",
        () =>
          merge([{ region_id: ids.r2, period: EARLY, about_type: "region" }]),
        INVALID("records.0.about_id"),
      ],
      [
        "merge: the kind is cleared and the id stays",
        "w",
        () => merge([{ region_id: ids.r2, period: EARLY, about_type: null }]),
        INVALID("records.0.about_type"),
      ],
      [
        "merge: the whole pair",
        "w",
        () =>
          merge([
            {
              region_id: ids.r2,
              period: EARLY,
              about_type: "region",
              about_id: ids.r1,
            },
          ]),
        DONE,
      ],
      ...[EARLY, FREE].map((period): Case => [
        `keepExisting: an id without its kind, ${period === FREE ? "a free" : "a taken"} key`,
        "w",
        () => keep([{ region_id: ids.r2, period, about_id: ids.PB }]),
        INVALID("records.0.about_type"),
      ]),
      ...[EARLY, FREE].map((period): Case => [
        `keepExisting: an invisible target, ${period === FREE ? "a free" : "a taken"} key`,
        "b",
        () => keep([{ region_id: ids.r1, period, project_id: ids.PA }]),
        INVALID("records.0.project_id"),
      ]),
    ])("%s", (_, ...rest) => check(...rest))
  })

  // Гонку двох замін доводить задача з DML; тут — що замок один на набір.
  it("replace locks its set, merge locks nothing", async () => {
    const locks = async (call: WriteCall) => {
      const result = await writeAs(tx.client(), ids.w!, call, {
        after: `SELECT l.objid::text AS k FROM pg_locks l WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.classid = ${REGISTER_WRITE_LOCK_SPACE}`,
      })
      if (!("rows" in result)) throw new Error(JSON.stringify(result))
      return result.after!.map((r) => String(r.k))
    }
    const set = await locks(replace({ period: EARLY }))
    expect(set).toHaveLength(1)
    expect(await locks(replace({ period: LATE }))).toEqual(set)
    for (const other of [
      replace({ period: NEXT }),
      replace({ period: EARLY, region_id: null }),
      {
        ...replace({ period: EARLY }),
        filter: { org_id: ids.B, period: EARLY },
      },
    ])
      expect(await locks(other)).not.toEqual(set)
    expect(await locks(merge([{ period: EARLY }]))).toEqual([])
  })

  /**
   * План умови ключа: судиться план самого оператора ядра під RLS ролі команд
   * (`auto_explain` з вкладеними операторами), і після шостого виконання, коли
   * plpgsql уже міг узяти узагальнений план.
   */
  describe("the key condition uses the key index", () => {
    /** `count` рядків A: кожен сьомий без регіону, кожен п'ятий без предмета. */
    const grow = async (client: pg.Client, from: number, to: number) => {
      await client.query(
        `INSERT INTO public.${SUBJECT_PRICE_TABLE} (org_id, region_id, subject_type, subject_id, period, price)
         SELECT $1, CASE WHEN i % 7 = 0 THEN NULL WHEN i % 2 = 0 THEN $2::uuid ELSE $3::uuid END,
                CASE WHEN i % 5 = 0 THEN NULL ELSE 'project' END,
                CASE WHEN i % 5 = 0 THEN NULL ELSE $4::uuid END,
                '1900-01-01 00:00+00'::timestamptz + (i || ' days')::interval, 1
         FROM generate_series($5::int, $6::int) i`,
        [ids.A, ids.r1, ids.r2, ids.PA, from, to]
      )
      await client.query(`ANALYZE public.${SUBJECT_PRICE_TABLE}`)
    }

    /** Функція з порожнім кешем планів — як у новій сесії. */
    const forgetPlans = async (client: pg.Client) => {
      const unit = model.sqlUnits.find((u) =>
        u.identity.startsWith(`function:public.${SUBJECT_PRICE_TABLE}_write(`)
      )!
      await client.query(unit.sql)
    }

    const plansOf = async (client: pg.Client, call: WriteCall, times = 1) => {
      const plans: { nodes: Node[]; scan: Node }[] = []
      const scanOf = (node: Node): Node | undefined =>
        node["Relation Name"] === SUBJECT_PRICE_TABLE ||
        String(node["Node Type"]).startsWith("Bitmap")
          ? node
          : (node.Plans ?? []).map(scanOf).find((n) => n !== undefined)
      const onNotice = (notice: { severity?: string; message?: string }) => {
        const message = notice.message ?? ""
        const start = message.indexOf("plan:")
        if (notice.severity !== "LOG" || start < 0) return
        const parsed = JSON.parse(message.slice(start + "plan:".length)) as {
          "Query Text": string
          Plan: Node
        }
        if (!parsed["Query Text"].includes(`public.${SUBJECT_PRICE_TABLE} r`))
          return
        plans.push({ nodes: nodesOf(parsed.Plan), scan: scanOf(parsed.Plan)! })
      }
      await client.query("SAVEPOINT plans")
      client.on("notice", onNotice)
      try {
        await asStackSuperuser(client, async () => {
          const { rows } = await client.query<{ loaded: boolean }>(
            "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_settings WHERE name = 'auto_explain.log_min_duration') AS loaded"
          )
          if (!rows[0]!.loaded) await client.query("LOAD 'auto_explain'")
          for (const setting of [
            "auto_explain.log_min_duration = 0",
            "auto_explain.log_nested_statements = on",
            "auto_explain.log_format = 'json'",
            "client_min_messages = log",
          ])
            await client.query(`SET LOCAL ${setting}`)
        })
        for (let i = 0; i < times; i++)
          expect(await writeAs(client, ids.w!, call)).toHaveProperty("rows")
        return plans
      } finally {
        client.off("notice", onNotice)
        await client.query("ROLLBACK TO SAVEPOINT plans")
      }
    }

    const RECORDS = 12
    const day = (i: number) =>
      new Date(Date.UTC(1900, 0, 1 + i, 12)).toISOString()
    /** `RECORDS` записів, повністю названих або з порожніми вимірами. */
    const merge = (nulls: boolean): WriteCall => ({
      filter: { org_id: ids.A },
      records: Array.from({ length: RECORDS }, (_, i) => ({
        ...(nulls
          ? {}
          : {
              region_id: ids.r1,
              subject_type: "project",
              subject_id: ids.PA,
            }),
        period: day(i),
        price: 1,
      })),
      mode: "merge",
    })

    const KEY = ["org_id", "region_id", "subject_type", "subject_id", "period"]
    const expectIndexed = (
      plans: Awaited<ReturnType<typeof plansOf>>,
      columns: readonly string[],
      count: number
    ) => {
      expect(plans).toHaveLength(count)
      for (const { scan } of plans) {
        const condition = String(scan["Index Cond"])
        expect(
          columns.filter((c) => !condition.includes(`${c} `)),
          JSON.stringify(scan)
        ).toEqual([])
      }
    }

    it("keeps the condition in Index Cond on a large table and after it grew", async () => {
      const client = tx.client()
      await client.query("SAVEPOINT grown")
      // Перші виклики — на майже порожній таблиці: тут план кешу обирається.
      await grow(client, 1, 5)
      for (const nulls of [false, true]) await plansOf(client, merge(nulls))
      await grow(client, 6, 100_000)
      for (const nulls of [false, true])
        expectIndexed(await plansOf(client, merge(nulls)), KEY, RECORDS)
      // Типовий режим: кеш порожній, таблиця вже велика.
      for (const nulls of [false, true]) {
        await forgetPlans(client)
        expectIndexed(await plansOf(client, merge(nulls)), KEY, RECORDS)
      }
      // Набір заміни: умова — лише за названими ключами `filter`.
      for (const period of [day(3), day(35)])
        for (const region_id of [ids.r1!, null]) {
          await forgetPlans(client)
          expectIndexed(
            await plansOf(
              client,
              {
                filter: {
                  org_id: ids.A,
                  region_id,
                  subject_type: null,
                  subject_id: null,
                  period,
                },
                records: [],
                mode: "replace",
              },
              8
            ),
            KEY,
            8
          )
        }
      await client.query("ROLLBACK TO SAVEPOINT grown")
    }, 120_000)

    // Решту умов планувальник ділить між індексом і фільтром за ціною, тож
    // тримається лише те, що читання не виходить за тенант.
    it("reads a set with an unnamed dimension through the scope of the key index", async () => {
      const client = tx.client()
      await client.query("SAVEPOINT tenants")
      await grow(client, 1, 10_000)
      for (let i = 0; i < 9; i++) {
        const org = randomUUID()
        await insert(client, "organization", { id: org })
        await client.query(
          `INSERT INTO public.${SUBJECT_PRICE_TABLE} (org_id, period, price)
           SELECT $1, '1900-01-01 00:00+00'::timestamptz + (i || ' days')::interval, 1
           FROM generate_series(1, 10000) i`,
          [org]
        )
      }
      await client.query(`ANALYZE public.${SUBJECT_PRICE_TABLE}`)
      const index = model.physical.tables
        .find((t) => t.name === SUBJECT_PRICE_TABLE)!
        .uniques.find((u) => u.columns.join() === KEY.join())!.name
      const subject = { subject_type: "project", subject_id: ids.PA }
      for (const filter of [
        // Не названо період, порожній регіон.
        { org_id: ids.A, region_id: null, ...subject },
        // Не названо предмет, порожній регіон.
        { org_id: ids.A, region_id: null, period: day(9) },
      ]) {
        await forgetPlans(client)
        const plans = await plansOf(
          client,
          { filter, records: [], mode: "replace" },
          8
        )
        expect(plans).toHaveLength(8)
        for (const { nodes } of plans) {
          const plan = JSON.stringify(nodes[0])
          expect(
            nodes.filter((n) => n["Node Type"] === "Seq Scan"),
            plan
          ).toEqual([])
          const access = nodes.filter((n) => n["Index Name"] === index)
          expect(access.length, plan).toBeGreaterThan(0)
          // `= ANY` дає політика RLS, рівність — умова ядра.
          for (const node of access)
            expect(String(node["Index Cond"]), plan).toMatch(
              /\borg_id = (?!ANY)/
            )
        }
      }
      await client.query("ROLLBACK TO SAVEPOINT tenants")
    }, 120_000)
  })
})
