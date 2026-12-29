import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import {
  COMMAND_CORE_ERRORS,
  SIGNAL_OUTBOX,
  ZERO_UUID,
  type CommandContext,
} from "simetra/model"
import {
  GLOBAL_BANNER_ID,
  ORG_BANNER_ID,
  ORG_KIND_ID,
  SUBJECT_PRICE_ID,
  SUBJECT_PRICE_TABLE,
  unmarkedOrgScope,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { REGISTER_WRITE_LOCK_SPACE } from "../../src/compiler/register-write-units"
import {
  asStackSuperuser,
  claimsFor,
  commandAs,
  commandSteps,
  type Refusal,
} from "./connection"
import {
  OUTSIDE_COLUMN,
  OUTSIDE_MARK,
  addOutsideColumn,
} from "./outside-column.support"
import { deploy, describeTransaction, insert, type Seed } from "./rights-seed"
import {
  APPROVE_ID,
  BANNER_TABLE,
  GLOBAL_BANNER_TABLE,
  LIMIT_ID,
  LIMIT_TABLE,
  TAG_ID,
  TAG_TABLE,
  invalidateRow,
  kernelCall,
  outboxInsert,
  registerWriteModel,
  seedRegisterWrite,
  signalsOf,
  writeAs,
  type Mode,
  type SignalRow,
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
/** Запис на місці, право було, а DML його не торкнувся. */
const SKIPPED: Refusal = {
  code: "42501",
  message: "command.forbidden",
  detail: "skipped",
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
/** Початок того самого дня в Києві: повз ядро таблиця бере лише його. */
const FREE_DAY = "2033-05-04T21:00:00Z"
/** Регістр накопичення домену: ядра запису не має. */
const TASK_HOURS_ID = uuid(6530)

type Node = Record<string, unknown> & { Plans?: Node[] }
const nodesOf = (node: Node): Node[] => [
  node,
  ...(node.Plans ?? []).flatMap(nodesOf),
]

/** Виконує `fn` і відкочує засів, зокрема після збою. */
async function seeded(client: pg.Client, fn: () => Promise<void>) {
  await client.query("SAVEPOINT seeded")
  try {
    await fn()
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT seeded")
  }
}

const row = (text: string) => text.split(" ").sort().join(" ")
const rows = (...texts: string[]) => texts.map(row).sort()

/**
 * Рядки регістра після успіху: ідентифікатори засіву — іменами, період — днем
 * у Києві, порожні поля прибрано.
 */
async function storedAfter(
  client: pg.Client,
  ids: Seed,
  call: WriteCall,
  user: string
): Promise<string[] | Refusal> {
  const table = call.table ?? SUBJECT_PRICE_TABLE
  const result = await writeAs(client, ids[user]!, call, {
    after: `SELECT jsonb_strip_nulls(to_jsonb(s.*)${table === SUBJECT_PRICE_TABLE ? " || jsonb_build_object('period', to_char(s.period AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM-DD'))" : ""}) AS row FROM public.${table} s`,
  })
  if (!("rows" in result)) return result
  const labels = Object.fromEntries(
    ["A", "B", "PA", "PB", "r1", "r2", "rB"].map((k) => [ids[k]!, k])
  )
  return result
    .after!.map((r) =>
      row(
        Object.entries(r.row as Record<string, unknown>)
          .map(([k, v]) => `${k}=${labels[String(v)] ?? String(v)}`)
          .join(" ")
      )
    )
    .sort()
}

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
    // Тенант, у якому жоден користувач не учасник.
    ids.foreign = randomUUID()
    await insert(client, "organization", { id: ids.foreign })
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
        "an unknown mode",
        "w",
        () => ({ ...merge([]), mode: "upsert" }),
        INVALID("mode"),
      ],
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

  // Образи `rowJson` звіряють поля, а назовні не йдуть: ні в успіху, ні у
  // відмові. Колонка поза моделлю звірки не зачіпає.
  it("expected ignores a column outside the model and answers without it", () =>
    seeded(tx.client(), async () => {
      const client = tx.client()
      await addOutsideColumn(client, SUBJECT_PRICE_TABLE)
      const write = (price: number) =>
        writeAs(
          client,
          ids.w!,
          merge(
            [{ region_id: ids.r1, period: EARLY, price: 1 }],
            [{ region_id: ids.r1, period: EARLY, price }]
          ),
          {
            after: `SELECT price::text AS price, ${OUTSIDE_COLUMN} AS mark FROM public.${SUBJECT_PRICE_TABLE} WHERE region_id = '${ids.r1}'`,
          }
        )
      expect(await write(10)).toEqual({
        ...DONE,
        after: [
          { price: expect.stringMatching(/^1(\.0+)?$/), mark: OUTSIDE_MARK },
        ],
      })
      expect(await write(9)).toEqual(CONFLICT)
    }))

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
        "merge: the kind alone keeps the stored id",
        "w",
        () =>
          merge([{ region_id: ids.r2, period: EARLY, about_type: "project" }]),
        DONE,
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
   * Що лишилось у базі після успіху. Відмова перериває транзакцію цілою, тож
   * «жоден запис не змінився» для неї не окремий доказ.
   */
  describe("what is written", () => {
    const written = (call: WriteCall, user = "w") =>
      storedAfter(tx.client(), ids, call, user)
    const D = "period=2031-01-02"
    const ONE = `org_id=A region_id=r1 ${D} comment=one project_id=PA`
    const TWO = `org_id=A region_id=r2 ${D} about_type=project about_id=PA`
    const R1 = `${ONE} price=10`
    const R2 = `${TWO} price=20`
    const EMPTY = `org_id=A ${D} price=5`
    const B = `org_id=B ${D} price=50`

    const NEW = "org_id=A region_id=r1 subject_type=project subject_id=PA"
    /** Змінити r1, вставити запис іншого поєднання порожніх вимірів. */
    const change = () => [
      { region_id: ids.r1, price: 11 },
      {
        region_id: ids.r1,
        subject_type: "project",
        subject_id: ids.PA,
        price: 1,
      },
    ]
    it.each<[WriteCall["mode"], string[]]>([
      ["merge", [`${ONE} price=11`, `${NEW} ${D} price=1`, R2, EMPTY, B]],
      ["replace", [`${ONE} price=11`, `${NEW} ${D} price=1`, B]],
      ["keepExisting", [R1, `${NEW} ${D} price=1`, R2, EMPTY, B]],
    ])("case 6: %s over the same seed", async (mode, expected) => {
      expect(
        await written({ ...replace({ period: EARLY }, change()), mode })
      ).toEqual(rows(...expected))
    })

    it("case 7: an unnamed field stays, an explicit null empties", async () => {
      expect(
        await written(
          merge([
            { region_id: ids.r1, period: EARLY, comment: null },
            { region_id: ids.r2, period: EARLY, comment: "two" },
          ])
        )
      ).toEqual(
        rows(
          `org_id=A region_id=r1 ${D} project_id=PA price=10`,
          `${R2} comment=two`,
          EMPTY,
          B
        )
      )
    })

    it("a record that already has the named values is not written", async () => {
      const versions = `SELECT s.region_id AS r, s.ctid::text AS v FROM public.${SUBJECT_PRICE_TABLE} s WHERE s.org_id = '${ids.A}' ORDER BY s.price`
      const before = (await tx.client().query(versions)).rows
      const result = await writeAs(
        tx.client(),
        ids.w!,
        merge([
          { region_id: ids.r1, period: EARLY, price: "10.0" },
          { region_id: ids.r2, period: EARLY, price: 21 },
        ]),
        { after: versions }
      )
      if (!("rows" in result)) throw new Error(JSON.stringify(result))
      const changed = result
        .after!.filter((now, i) => now.v !== before[i].v)
        .map((now) => now.r as unknown)
      expect(changed).toEqual([ids.r2])
    })

    it("case 9: a set of one tenant leaves the same key of another", async () => {
      expect(await written(replace({ region_id: null }))).toEqual(
        rows(R1, R2, B)
      )
    })

    it("case 11: a key changes in two operations of one package", async () => {
      const claims = claimsFor("user", ids.w!)
      const { completed, refusal } = await commandSteps(tx.client(), claims, [
        kernelCall(replace({ region_id: ids.r1, period: EARLY })),
        kernelCall(
          merge([
            { region_id: ids.r1, period: NEXT, comment: "one", price: 10 },
          ])
        ),
        {
          check: async (client) =>
            (
              await client.query(
                `SELECT to_char(s.period AT TIME ZONE 'Europe/Kyiv', 'DD') AS day, s.comment FROM public.${SUBJECT_PRICE_TABLE} s WHERE s.region_id = $1`,
                [ids.r1]
              )
            ).rows,
        },
      ])
      expect(refusal).toBeUndefined()
      expect(completed.at(-1)).toEqual([{ day: "03", comment: "one" }])
    })

    it("case 12: append alone inserts and leaves a taken key as it is", async () => {
      expect(
        await written(
          keep([
            { region_id: ids.r1, period: EARLY, price: 1 },
            { region_id: ids.r1, period: NEXT, price: 2 },
          ]),
          "j"
        )
      ).toEqual(
        rows(
          R1,
          "org_id=A region_id=r1 period=2031-01-03 price=2",
          R2,
          EMPTY,
          B
        )
      )
    })

    it("case 20: replace leaves the records the actor does not see", async () => {
      expect(await written(replace({ period: EARLY }), "b")).toEqual(
        rows(R2, EMPTY, B)
      )
    })

    it("case 25: expected over some fields, records and patterns in any order", async () => {
      expect(
        await written(
          merge(
            [
              { period: EARLY, price: 6 },
              { region_id: ids.r1, period: EARLY, price: 11 },
              { region_id: ids.r2, period: EARLY, comment: "x" },
            ],
            [
              { region_id: ids.r2, period: EARLY, comment: null },
              { region_id: ids.r1, period: EARLY, price: 10 },
              { period: EARLY, price: 5 },
            ]
          )
        )
      ).toEqual(
        rows(`${ONE} price=11`, `${R2} comment=x`, `org_id=A ${D} price=6`, B)
      )
    })

    it("case 26: replace with expected deletes what was seen", async () => {
      expect(
        await written(
          replace({ region_id: ids.r1 }, [], [{ period: EARLY, ...one() }])
        )
      ).toEqual(rows(R2, EMPTY, B))
    })

    it("half of a stored pair is written with the other half", async () => {
      expect(
        await written(
          merge([{ region_id: ids.r2, period: EARLY, about_type: "project" }])
        )
      ).toEqual(rows(R1, R2, EMPTY, B))
    })

    it("a record changed earlier in the same transaction changes again", async () => {
      // `upper` міняє сам обробник: у базі не те, що писало ядро.
      const step = (comment: string, seen: string) =>
        kernelCall(
          merge(
            [{ region_id: ids.r1, period: EARLY, comment }],
            [{ region_id: ids.r1, period: EARLY, comment: seen }]
          )
        )
      const { completed, refusal } = await commandSteps(
        tx.client(),
        claimsFor("user", ids.w!),
        [
          step("upper", "one"),
          step("last", "UPPER"),
          {
            check: async (client) =>
              (
                await client.query(
                  `SELECT s.comment FROM public.${SUBJECT_PRICE_TABLE} s WHERE s.region_id = $1`,
                  [ids.r1]
                )
              ).rows,
          },
        ]
      )
      expect(refusal).toBeUndefined()
      expect(completed.at(-1)).toEqual([{ comment: "last" }])
    })
  })

  // Рядки outbox дає лише Postgres: вставку судить політика ролі команд.
  describe("the change signal", () => {
    const signals = (user: string, ...calls: WriteCall[]) =>
      signalsOf(tx.client(), ids[user]!, ...calls)
    const PRICE = (scope = "A") =>
      invalidateRow(ORG_KIND_ID, ids[scope]!, SUBJECT_PRICE_ID)

    it.each<[string, () => WriteCall]>([
      ["merge of a changed record", () => merge([{ period: EARLY, price: 6 }])],
      ["merge of a new record", () => merge([{ period: FREE, price: 6 }])],
      ["replace that only deletes", () => replace({ region_id: ids.r1 })],
      [
        "replace that deletes, changes and inserts",
        () =>
          replace({ period: EARLY }, [
            { region_id: ids.r1, price: 11 },
            { price: 6 },
            { region_id: ids.r1, subject_type: "project", subject_id: ids.PA },
          ]),
      ],
    ])("case 16: %s sends one", async (_, call) => {
      expect(await signals("w", call())).toEqual([PRICE()])
    })

    it.each<[string, () => WriteCall]>([
      ["merge of no records", () => merge([])],
      [
        "merge of a record with only its key",
        () => merge([{ region_id: ids.r1, period: EARLY }]),
      ],
      [
        "merge of the same values",
        () =>
          merge([
            { region_id: ids.r1, period: EARLY, price: "10.0", comment: "one" },
            { period: EARLY, price: 5 },
          ]),
      ],
      [
        "replace by the same set",
        () =>
          replace({ region_id: ids.r1 }, [
            { period: EARLY, price: 10, comment: "one", project_id: ids.PA },
          ]),
      ],
      ["replace of an empty set", () => replace({ period: FREE })],
    ])("case 16: %s sends none", async (_, call) => {
      expect(await signals("w", call())).toEqual([])
    })

    it("sends one per operation to the channel of its own scope", async () => {
      expect(
        await signals("w", merge([{ period: FREE, price: 1 }]), {
          filter: { org_id: ids.B },
          records: [{ period: FREE, price: 1 }],
          mode: "merge",
        })
      ).toEqual([PRICE("A"), PRICE("B")])
    })

    // `j` має лише `append`: сигнал не каже йому, чи ключ зайнятий.
    it.each<[string, () => unknown[]]>([
      ["a free key", () => [{ region_id: ids.r1, period: NEXT, price: 2 }]],
      ["a taken key", () => [{ region_id: ids.r1, period: EARLY, price: 2 }]],
      ["no records", () => []],
    ])("case 12: keepExisting of %s sends the same one", async (_, records) => {
      expect(await signals("j", keep(records()))).toEqual([PRICE()])
    })

    // Записів немає, тож право над записом не судить нічого: відмову дає лише
    // право режиму в скоупі.
    it.each<[string, () => WriteCall]>([
      [
        "a member without the right",
        () => ({ ...keep([]), table: LIMIT_TABLE }),
      ],
      [
        "a user of another tenant",
        () => ({ ...keep([]), filter: { org_id: ids.foreign } }),
      ],
      [
        "a user without the right of an unscoped register",
        () => ({ ...keep([]), filter: {}, table: GLOBAL_BANNER_TABLE }),
      ],
    ])("keepExisting of no records by %s is refused", async (_, call) => {
      expect(await signals("j", call())).toEqual(NO_RIGHT)
    })

    it("keepExisting by the right of a dimension alone is accepted", async () => {
      expect(
        await signals("j", keep([{ region_id: ids.r1, period: FREE }]))
      ).toEqual([PRICE()])
    })

    describe("case 16: a row written past the kernel", () => {
      const BY_POLICY: Refusal = {
        code: "42501",
        message: `new row violates row-level security policy for table "${SIGNAL_OUTBOX.name}"`,
      }
      const WRITE = { action: "write", object: SUBJECT_PRICE_TABLE }
      const own = () => PRICE()
      const change = () => ({
        ...PRICE(),
        data: {
          object: SUBJECT_PRICE_ID,
          op: "update",
          keys: { id: randomUUID() },
          row_ver: 1,
        },
      })
      const other = (object: string) => () =>
        invalidateRow(ORG_KIND_ID, ids.A!, object)
      it.each<
        [
          string,
          Pick<CommandContext, "action" | "object"> | undefined,
          () => SignalRow,
          boolean,
        ]
      >([
        ["own channel under write", WRITE, own, true],
        ["own channel under append", { ...WRITE, action: "append" }, own, true],
        [
          "own channel under a custom action",
          { ...WRITE, action: APPROVE_ID },
          own,
          false,
        ],
        ["own channel without a context", undefined, own, false],
        [
          "own channel under another register",
          { ...WRITE, object: LIMIT_TABLE },
          own,
          false,
        ],
        [
          "own channel under an object",
          { action: "update", object: "project" },
          own,
          false,
        ],
        ["the channel of another register", WRITE, other(LIMIT_ID), false],
        [
          "the channel of an accumulation register",
          WRITE,
          other(TASK_HOURS_ID),
          false,
        ],
        ["a row change in the own channel", WRITE, change, false],
        [
          "an extra field in the own channel",
          WRITE,
          () => ({ ...own(), data: { ...own().data, region_id: ids.r1 } }),
          false,
        ],
        [
          "own channel of a foreign tenant",
          WRITE,
          () => invalidateRow(ORG_KIND_ID, ids.foreign!, SUBJECT_PRICE_ID),
          false,
        ],
      ])("%s", async (_, context, signal, allowed) => {
        const step = outboxInsert(signal())
        const { completed, refusal } = await commandSteps(
          tx.client(),
          claimsFor("user", ids.w!),
          [
            {
              ...step,
              ...(context === undefined
                ? {}
                : { context: { ...context, root: ZERO_UUID } }),
            },
          ]
        )
        expect(refusal).toEqual(allowed ? undefined : BY_POLICY)
        expect(completed).toHaveLength(allowed ? 1 : 0)
      })
    })
  })

  describe("case 19: the register context gives no right of an object root", () => {
    const REGISTER: CommandContext = {
      action: "write",
      object: GLOBAL_BANNER_TABLE,
      root: ZERO_UUID,
    }

    it("the root of an object label is NULL, of the register the zero one", async () => {
      const roots = await commandAs(
        tx.client(),
        claimsFor("user", ids.g!),
        REGISTER,
        "SELECT simetra.command_root('organization') AS object, simetra.command_root($1) AS register",
        { params: [GLOBAL_BANNER_TABLE] }
      )
      expect(roots).toEqual({ rows: [{ object: null, register: ZERO_UUID }] })
    })

    // Право створити організацію `g` має, тож відмову дає лише корінь.
    it("a scope root with the zero id is inserted only under its own context", async () => {
      const add = (context: CommandContext) =>
        commandAs(
          tx.client(),
          claimsFor("user", ids.g!),
          context,
          "INSERT INTO public.organization (id) VALUES ($1)",
          { params: [ZERO_UUID] }
        )
      expect(
        await add({ action: "create", object: "organization", root: ZERO_UUID })
      ).toEqual({ rows: [] })
      expect(await add(REGISTER)).toEqual({
        code: "42501",
        message:
          'new row violates row-level security policy for table "organization"',
      })
    })

    it("the kernel of an object refuses it", async () => {
      expect(
        await commandAs(
          tx.client(),
          claimsFor("user", ids.w!),
          { ...REGISTER, object: SUBJECT_PRICE_TABLE },
          "SELECT public.project_save($1::jsonb, NULL::bigint, NULL::jsonb)",
          { params: [JSON.stringify({ id: ZERO_UUID, org_id: ids.A })] }
        )
      ).toEqual(CONTEXT)
    })
  })

  describe("case 23: a subscription handler", () => {
    it.each<Case>([
      [
        "skips a change",
        "w",
        () => merge([{ region_id: ids.r1, period: EARLY, comment: "skip" }]),
        SKIPPED,
      ],
      [
        "skips a change, with expected",
        "w",
        () =>
          merge(
            [{ region_id: ids.r1, period: EARLY, comment: "skip" }],
            [{ region_id: ids.r1, period: EARLY, comment: "one" }]
          ),
        SKIPPED,
      ],
      [
        "skips one change of several",
        "w",
        () =>
          merge([
            { region_id: ids.r1, period: EARLY, comment: "x" },
            { period: EARLY, comment: "skip" },
          ]),
        SKIPPED,
      ],
      [
        "skips an insert",
        "w",
        () =>
          merge([
            { period: FREE, comment: "x" },
            { period: NEXT, comment: "skip" },
          ]),
        SKIPPED,
      ],
      [
        "skips an insert of keepExisting: not told apart from a taken key",
        "w",
        () => keep([{ period: FREE, comment: "skip" }]),
        DONE,
      ],
      [
        "raises its own 23505: not a race",
        "w",
        () => merge([{ period: FREE, comment: "duplicate" }]),
        { code: "23505", message: "handler" },
      ],
    ])("%s", (_, ...rest) => check(...rest))

    it("skips a delete", async () => {
      const client = tx.client()
      await seeded(client, async () => {
        await insert(client, SUBJECT_PRICE_TABLE, {
          org_id: ids.A,
          region_id: ids.r1,
          period: FREE_DAY,
          comment: "keep",
        })
        await check("w", () => replace({ region_id: ids.r1 }), SKIPPED)
      })
    })
  })

  // Ідентифікатор без виду ядро окремо не відмовляє, тож судить його той
  // запис, що вид додає.
  it("a kind over the stored id of another tenant is refused", async () => {
    const client = tx.client()
    await seeded(client, async () => {
      await insert(client, SUBJECT_PRICE_TABLE, {
        org_id: ids.A,
        region_id: ids.r1,
        period: FREE_DAY,
        about_id: ids.PB,
      })
      for (const mode of ["merge", "replace"] as const)
        await check(
          "w",
          () => ({
            ...replace({ region_id: ids.r1, period: FREE }, [
              { about_type: "project" },
            ]),
            mode,
          }),
          INVALID("records.0.about_id")
        )
    })
  })

  /**
   * План умови ключа: судиться план самого оператора ядра під RLS ролі команд
   * (`auto_explain` з вкладеними операторами), зокрема після восьмого виклику в
   * сесії, коли plpgsql уже міг узяти узагальнений план.
   */
  describe("the key condition uses the key index", () => {
    /** `count` рядків A: кожен сьомий без регіону, кожен п'ятий без предмета. */
    const grow = async (client: pg.Client, from: number, to: number) => {
      await client.query(
        `INSERT INTO public.${SUBJECT_PRICE_TABLE} (org_id, region_id, subject_type, subject_id, period, price)
         SELECT $1, CASE WHEN i % 7 = 0 THEN NULL WHEN i % 2 = 0 THEN $2::uuid ELSE $3::uuid END,
                CASE WHEN i % 5 = 0 THEN NULL ELSE 'project' END,
                CASE WHEN i % 5 = 0 THEN NULL ELSE $4::uuid END,
                date_trunc('day', '1900-01-01 12:00+00'::timestamptz + (i || ' days')::interval, 'Europe/Kyiv'), 1
         FROM generate_series($5::int, $6::int) i`,
        [ids.A, ids.r1, ids.r2, ids.PA, from, to]
      )
      await client.query(`ANALYZE public.${SUBJECT_PRICE_TABLE}`)
    }

    /** Десять тенантів порівну: A і дев'ять без регіонів. */
    const growTenants = async (client: pg.Client) => {
      await grow(client, 1, 10_000)
      for (let i = 0; i < 9; i++) {
        const org = randomUUID()
        await insert(client, "organization", { id: org })
        await client.query(
          `INSERT INTO public.${SUBJECT_PRICE_TABLE} (org_id, period, price)
         SELECT $1, date_trunc('day', '1900-01-01 12:00+00'::timestamptz + (i || ' days')::interval, 'Europe/Kyiv'), 1
         FROM generate_series(1, 10000) i`,
          [org]
        )
      }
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
      const plans: { dml: string; nodes: Node[]; scan: Node }[] = []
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
        const nodes = nodesOf(parsed.Plan)
        const scan = nodes.find(
          (n) =>
            n["Relation Name"] === SUBJECT_PRICE_TABLE &&
            n["Node Type"] !== "ModifyTable"
        )!
        plans.push({
          dml: String(
            nodes.find((n) => n["Node Type"] === "ModifyTable")?.Operation ??
              "Select"
          ),
          nodes,
          scan:
            scan["Node Type"] === "Bitmap Heap Scan"
              ? scan.Plans!.at(-1)!
              : scan,
        })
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

    const day = (i: number) =>
      new Date(Date.UTC(1900, 0, 1 + i, 12)).toISOString()
    /** Виміри `i`-го рядка `grow`: два порожні, один порожній, жодного. */
    const dimensions = (i: number) => ({
      region_id: i % 7 === 0 ? null : i % 2 === 0 ? ids.r1 : ids.r2,
      ...(i % 5 === 0
        ? { subject_type: null, subject_id: null }
        : { subject_type: "project", subject_id: ids.PA }),
    })
    /** Поєднання порожніх вимірів: жодного, регіон, предмет, усі. */
    const PATTERNS = [2, 7, 10, 35]
    const change = (numbers: readonly number[]): WriteCall => ({
      filter: a(),
      records: numbers.map((i) => ({
        ...dimensions(i),
        period: day(i),
        price: 2,
      })),
      mode: "merge",
    })

    const KEY = ["org_id", "region_id", "subject_type", "subject_id", "period"]
    type Plans = Awaited<ReturnType<typeof plansOf>>
    /** Один запис: увесь ключ — умова доступу за індексом. */
    const expectIndexed = (plans: Plans, dml: readonly string[]) => {
      expect(plans.map((p) => p.dml)).toEqual(dml)
      for (const { scan } of plans) {
        const condition = String(scan["Index Cond"])
        expect(
          KEY.filter((c) => !condition.includes(`${c} `)),
          JSON.stringify(scan)
        ).toEqual([])
      }
    }

    it("one record: the whole key in Index Cond on a large table and after it grew", async () => {
      const client = tx.client()
      await seeded(client, async () => {
        // Перші виклики — на майже порожній таблиці: тут план кешу обирається.
        await grow(client, 1, 5)
        for (let i = 0; i < 8; i++) await plansOf(client, change([2]))
        await grow(client, 6, 100_000)
        for (const i of PATTERNS)
          expectIndexed(await plansOf(client, change([i])), [
            "Select",
            "Update",
          ])
        await forgetPlans(client)
        for (const i of PATTERNS)
          expectIndexed(
            await plansOf(client, change([i]), 8),
            Array.from({ length: 8 }, () => ["Select", "Update"]).flat()
          )
        // Заміна з повним ключем у `filter`: читання й видалення.
        for (const i of PATTERNS)
          expectIndexed(
            await plansOf(
              client,
              {
                filter: a({ ...dimensions(i), period: day(i) }),
                records: [],
                mode: "replace",
              },
              8
            ),
            Array.from({ length: 8 }, () => ["Select", "Delete"]).flat()
          )
      })
    }, 120_000)

    // Набір може йти й з'єднанням за хешем: тоді порожні виміри — у фільтрі.
    // Узагальнений план названих вимірів не має ні там, ні там.
    it("a set with every pattern joins by the whole key on the eighth call", async () => {
      const client = tx.client()
      await seeded(client, async () => {
        await growTenants(client)
        // Дешеві виклики інших тестів лишили б середню ціну плану зі сталими
        // низькою, і узагальнений не обирався б ніколи.
        await forgetPlans(client)
        const plans = await plansOf(
          client,
          change(Array.from({ length: 500 }, (_, i) => i + 1)),
          8
        )
        const last = plans.slice(-2 * PATTERNS.length)
        expect(last.map((p) => p.dml)).toEqual([
          ...PATTERNS.map(() => "Select"),
          ...PATTERNS.map(() => "Update"),
        ])
        for (const { nodes } of last) {
          const text = (keys: readonly string[]) =>
            nodes
              .filter((n) => n["Parent Relationship"] !== "InitPlan")
              .flatMap((n) => keys.map((k) => String(n[k] ?? "")))
              .join(" ")
          const access = text(["Index Cond", "Hash Cond", "Merge Cond"])
          const filter = text(["Filter"])
          expect(
            KEY.filter(
              (c) =>
                !access.includes(`${c} `) &&
                !access.includes(`r.${c})`) &&
                !filter.includes(`(${c} IS NULL)`)
            ),
            JSON.stringify(nodes[0])
          ).toEqual([])
          // Незгорнутий прапорець поєднання — параметр узагальненого плану.
          expect(`${access} ${filter} ${text(["Join Filter"])}`).not.toMatch(
            /\$\d/
          )
        }
      })
    }, 120_000)

    // Решту умов планувальник ділить між індексом і фільтром за ціною, тож
    // тримається лише те, що читання не виходить за тенант.
    it("reads a set with an unnamed dimension through the scope of the key index", async () => {
      const client = tx.client()
      await seeded(client, async () => {
        await growTenants(client)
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
          const reads = plans.filter((p) => p.dml === "Select")
          expect(reads).toHaveLength(8)
          for (const { nodes } of reads) {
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
      })
    }, 120_000)
  })
})

// Модель без зайвих полів: у спільній вони є в кожного регістра, і «лише
// виміри» там не перевіриш.
describe("record set kernel of registers of other forms", () => {
  const tx = describeTransaction()
  let ids: Seed = {}
  beforeAll(async () => {
    const client = await tx.open()
    await deploy(client, await registerWriteModel("plain"))
    ids = await seedRegisterWrite(client)
  }, 120_000)
  afterAll(() => tx.close())
  const a = () => ({ org_id: ids.A })
  const written = (call: WriteCall) => storedAfter(tx.client(), ids, call, "w")

  it("case 6: a default for the unnamed field of a new record only", async () => {
    const client = tx.client()
    await seeded(client, async () => {
      await insert(client, LIMIT_TABLE, {
        org_id: ids.A,
        region_id: ids.r1,
        amount: 7,
      })
      expect(
        await written({
          filter: a(),
          records: [
            { region_id: ids.r1, note: "x" },
            { region_id: ids.r2, note: "y" },
            { note: "z", amount: null },
          ],
          mode: "merge",
          table: LIMIT_TABLE,
        })
      ).toEqual(
        rows(
          "org_id=A region_id=r1 amount=7 note=x",
          "org_id=A region_id=r2 amount=3 note=y",
          "org_id=A note=z"
        )
      )
    })
  })

  it.each<[WriteCall["mode"], string[]]>([
    ["merge", ["r1 x", "r1 y", "r2"]],
    ["replace", ["r1 x", "r1 y"]],
    ["keepExisting", ["r1 x", "r1 y", "r2"]],
  ])("case 6: %s on a register of dimensions only", async (mode, expected) => {
    const client = tx.client()
    await seeded(client, async () => {
      await insert(client, TAG_TABLE, {
        org_id: ids.A,
        region_id: ids.r1,
        tag: "x",
      })
      await insert(client, TAG_TABLE, { org_id: ids.A, region_id: ids.r2 })
      expect(
        await written({
          filter: a(),
          records: [
            { region_id: ids.r1, tag: "x" },
            { region_id: ids.r1, tag: "y" },
          ],
          ...(mode === "replace"
            ? {
                expected: [
                  { region_id: ids.r2 },
                  { region_id: ids.r1, tag: "x" },
                ],
              }
            : {}),
          mode,
          table: TAG_TABLE,
        })
      ).toEqual(
        rows(
          ...expected.map((text) => {
            const [region, tag] = text.split(" ")
            return `org_id=A region_id=${region!}${tag === undefined ? "" : ` tag=${tag}`}`
          })
        )
      )
    })
  })

  it("a register with no dimension holds one record per scope", async () => {
    const client = tx.client()
    await seeded(client, async () => {
      const banner = (records: unknown[], mode: WriteCall["mode"]) =>
        written({ filter: a(), records, mode, table: BANNER_TABLE })
      expect(await banner([{ text: "new" }], "merge")).toEqual([
        "org_id=A text=new",
      ])
      await insert(client, BANNER_TABLE, { org_id: ids.A, text: "old" })
      await insert(client, BANNER_TABLE, { org_id: ids.B, text: "other" })
      for (const [mode, records, left] of [
        ["merge", [{ text: "new" }], ["org_id=A text=new"]],
        ["keepExisting", [{ text: "new" }], ["org_id=A text=old"]],
        ["replace", [], []],
      ] as const)
        expect(await banner([...records], mode)).toEqual([
          ...left,
          "org_id=B text=other",
        ])
    })
  })

  // Ключ — лише носій скоупу; без полів зміни — самі вставки й видалення.
  it("signals the scope of a register with no dimension or no field", async () => {
    const signals = (table: string, records: unknown[], mode: Mode) =>
      signalsOf(tx.client(), ids.w!, { filter: a(), records, mode, table })
    const banner = [invalidateRow(ORG_KIND_ID, ids.A!, ORG_BANNER_ID)]
    expect(await signals(BANNER_TABLE, [{ text: "x" }], "merge")).toEqual(
      banner
    )
    expect(await signals(BANNER_TABLE, [], "merge")).toEqual([])
    const tag = [invalidateRow(ORG_KIND_ID, ids.A!, TAG_ID)]
    const record = { region_id: ids.r1, tag: "x" }
    const client = tx.client()
    expect(await signals(TAG_TABLE, [record], "merge")).toEqual(tag)
    await seeded(client, async () => {
      await insert(client, TAG_TABLE, { org_id: ids.A, ...record })
      expect(await signals(TAG_TABLE, [record], "merge")).toEqual([])
      expect(await signals(TAG_TABLE, [], "replace")).toEqual(tag)
    })
  })

  // Порожній ключ: жодна умова, групування чи з'єднання ядра колонок не має.
  describe("a register with an empty key", () => {
    const call = (
      mode: Mode,
      records: unknown[],
      expected?: unknown[]
    ): WriteCall => ({
      filter: {},
      records,
      expected,
      mode,
      table: GLOBAL_BANNER_TABLE,
    })
    const banner = (...args: Parameters<typeof call>) =>
      storedAfter(tx.client(), ids, call(...args), "g")
    const text = (value: string) => [`singleton=true text=${value}`]
    const stored = (fn: () => Promise<void>) =>
      seeded(tx.client(), async () => {
        await insert(tx.client(), GLOBAL_BANNER_TABLE, { text: "old" })
        await fn()
      })

    it.each<[Mode, stored: string[], empty: string[]]>([
      ["merge", text("new"), text("new")],
      ["replace", text("new"), text("new")],
      ["keepExisting", text("old"), text("new")],
    ])("%s of the record, stored and not", async (mode, over, empty) => {
      expect(await banner(mode, [{ text: "new" }])).toEqual(empty)
      await stored(async () => {
        expect(await banner(mode, [{ text: "new" }])).toEqual(over)
      })
    })

    it.each<[Mode, string[]]>([
      ["merge", text("old")],
      ["keepExisting", text("old")],
      ["replace", []],
    ])("%s of no records, stored and not", async (mode, left) => {
      expect(await banner(mode, [])).toEqual([])
      await stored(async () => {
        expect(await banner(mode, [])).toEqual(left)
      })
    })

    // Скоупу немає: вид і скоуп каналу — нулі, як в оракулі.
    it("signals the zero scope only for a change", async () => {
      const signals = (...args: Parameters<typeof call>) =>
        signalsOf(tx.client(), ids.g!, call(...args))
      const one = [invalidateRow(ZERO_UUID, ZERO_UUID, GLOBAL_BANNER_ID)]
      expect(await signals("merge", [])).toEqual([])
      expect(await signals("replace", [])).toEqual([])
      expect(await signals("merge", [{ text: "new" }])).toEqual(one)
      expect(await signals("keepExisting", [{ text: "new" }])).toEqual(one)
      await stored(async () => {
        expect(await signals("merge", [{ text: "old" }])).toEqual([])
        expect(await signals("replace", [{ text: "new" }])).toEqual(one)
        expect(await signals("replace", [])).toEqual(one)
        expect(await signals("keepExisting", [{ text: "new" }])).toEqual(one)
      })
    })

    it("a second record repeats the key", async () => {
      expect(await banner("merge", [{ text: "a" }, { text: "b" }])).toEqual(
        INVALID("records.1")
      )
    })

    it("expected: nothing is there, then a valid call in the same session", async () => {
      expect(await banner("merge", [{ text: "new" }], [])).toEqual(text("new"))
      expect(await banner("replace", [{ text: "new" }], [])).toEqual(
        text("new")
      )
      expect(await banner("replace", [], [])).toEqual([])
      await stored(async () => {
        for (const mode of ["merge", "replace"] as const) {
          expect(await banner(mode, [{ text: "new" }], [])).toEqual(CONFLICT)
          expect(
            await banner(mode, [{ text: "new" }], [{ text: "seen" }])
          ).toEqual(CONFLICT)
          expect(
            await banner(mode, [{ text: "new" }], [{ text: "old" }])
          ).toEqual(text("new"))
        }
        expect(await banner("replace", [], [{ text: "old" }])).toEqual([])
      })
    })
  })
})

// Множину скоупів може давати функція застосунку, і тоді скоуп зникає, а право
// в ньому лишається. DB, бо суд — політика й функція множини разом.
describe("record set kernel under a verbatim scope set function", () => {
  const tx = describeTransaction()
  let ids: Seed = {}
  beforeAll(async () => {
    const client = await tx.open()
    await deploy(client, await registerWriteModel("plain", unmarkedOrgScope()))
    ids = await seedRegisterWrite(client)
    await insert(client, LIMIT_TABLE, {
      org_id: ids.A,
      region_id: ids.r1,
      amount: 7,
    })
  }, 120_000)
  afterAll(() => tx.close())

  it("a set hidden with its scope is refused, not reported as replaced", async () => {
    const client = tx.client()
    const replace = (records: object[]) =>
      storedAfter(
        client,
        ids,
        {
          filter: { org_id: ids.A },
          records,
          mode: "replace",
          table: LIMIT_TABLE,
        },
        "w"
      )
    // Контроль: доки скоуп є, той самий виклик законний і набір видаляє
    expect(await replace([])).toEqual([])
    await client.query(
      "UPDATE public.organization SET deletion_mark = true WHERE id = $1",
      [ids.A]
    )
    // Стан досягнуто: право `write` у скоупі лишилось
    const { context } = kernelCall({
      filter: {},
      records: [],
      mode: "replace",
      table: LIMIT_TABLE,
    })
    expect(
      await commandAs(
        client,
        claimsFor("user", ids.w!),
        context,
        `SELECT simetra.has_right('write', '${LIMIT_TABLE}', 'any', NULL::uuid) AS held`
      )
    ).toEqual({ rows: [{ held: true }] })
    expect(await replace([])).toEqual(NO_RIGHT)
  })
})
