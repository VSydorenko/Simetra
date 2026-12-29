import {
  type BeforeWriteContext,
  type Candidate,
  type ObjectModule,
  type Operation,
  type RuntimeAttribute,
  type RuntimeSection,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { recordsOf } from "./diagnostics-support"
import { failureOf } from "./fake-database"
import {
  COMPANY,
  ID,
  OTHER,
  PAGE,
  SUBJECT,
  attributeOf,
  catalog,
  commandObject,
  pageCatalog,
  rootCatalog,
  sample,
} from "./fixtures"
import { createOrganization, session, setup, type Override } from "./harness"

/*
 * Збережене й кандидат у `beforeWrite`. Unit лічить оператори й дивиться, що
 * саме дістав хук; чи дорівнює кандидат записаному, доводить DB-тест.
 */

const ORDER = { kind: "Catalog" as const, name: "Order" }
const LINE = "abcdefab-6666-4666-8666-66666666666a"
const NEW = "abcdefab-7777-4777-8777-77777777777b"
const REF = "ABCDEFAB-8888-4888-8888-88888888888C"
const like = (from: string, over: Partial<RuntimeAttribute>) => ({
  ...attributeOf(from),
  ...over,
})
const [lines] = sample.tabularSections as [RuntimeSection]
const order = commandObject({
  name: "Order",
  table: "order",
  attributes: [
    like("code", { name: "code", column: "code", defaultValue: "NEW" }),
    like("link", { name: "company", column: "company_id", update: false }),
    ...["note", "owner", "link", "status", "count"].map(attributeOf),
    SUBJECT,
  ],
  tabularSections: [
    {
      ...lines,
      attributes: [
        like("count", { name: "qty", column: "qty", defaultValue: 1 }),
        like("count", { name: "price", column: "price" }),
        like("link", { name: "goods", column: "goods_id" }),
        like("note", { name: "memo", column: "memo" }),
      ],
    },
  ],
})
const orderCatalog = { ...catalog, objects: [...catalog.objects, order] }

type Args = Parameters<NonNullable<ObjectModule<object>["beforeWrite"]>>[0]
type Rows = Record<string, unknown>[]
type State = Candidate<Record<string, unknown>>
type Seen = Pick<Args, "draft"> & {
  ctx: BeforeWriteContext
  candidate: State
  stored?: State
}

const stored = { id: ID, version: 3, code: "A", company_id: COMPANY }
const rowOf = (id: string, over: object = {}) => ({
  ...{ id, parent_id: ID, line_number: 1 },
  ...{ qty: 2, price: 10, goods_id: OTHER, memo: null, ...over },
})
const isLinesRead = (text: string) =>
  text.startsWith("SELECT ") && text.includes("::text AS tabular")
const answers: Override = (text) => {
  if (text.includes(" AS missing "))
    return { rows: [{ version: "3", missing: null }] }
  if (isLinesRead(text))
    return {
      rows: [
        {
          row: JSON.stringify(stored),
          tabular: JSON.stringify({ sample_lines: [rowOf(LINE)] }),
        },
      ],
    }
  if (text.endsWith(" AS r")) return { rows: [{ r: JSON.stringify(stored) }] }
  return undefined
}

async function ran(
  op: Operation,
  look: (args: Seen) => unknown,
  answer = answers
) {
  let draft: unknown
  const env = await setup(answer, {
    catalog: orderCatalog,
    objectModules: {
      "Catalog.Order": {
        async beforeWrite(args: Args) {
          draft = args.draft
          await look(args as unknown as Seen)
          return args.draft
        },
      },
    },
  })
  const result = env.runtime.run(session, op)
  return { ...env, result, draft: () => draft }
}
const textsOf = (calls: readonly unknown[]) =>
  (calls as { text?: string }[]).flatMap(({ text }) => text ?? [])
const update = (over: object = {}): Operation =>
  ({
    ...{ action: "update", object: ORDER, id: ID, expectedVersion: 3 },
    ...over,
  }) as Operation

describe("оператори", () => {
  it("хук рядків не просив — жодного читання", async () => {
    const o = await ran(update({ values: { code: "B" } }), ({ candidate }) => {
      expect(candidate.values.code).toBe("B")
    })
    await o.result
    expect(textsOf(o.db.calls).filter(isLinesRead)).toEqual([])
  })

  it("одна ТЧ — одне читання, скільки б разів її не просили", async () => {
    const o = await ran(update(), async ({ candidate, stored }) => {
      const both = await Promise.all([
        candidate.rows("lines"),
        stored!.rows("lines"),
      ])
      expect(both[0]).toEqual(both[1])
      await candidate.rows("lines")
    })
    await o.result
    expect(textsOf(o.db.calls).filter(isLinesRead)).toHaveLength(1)
  })

  it("новий рядок читати нема звідки", async () => {
    const o = await ran(
      {
        ...{ action: "create", object: ORDER, id: ID },
        values: { company: COMPANY },
      },
      async ({ candidate, stored }) => {
        expect(stored).toBeUndefined()
        expect(await candidate.rows("lines")).toEqual([])
      }
    )
    await o.result
    expect(textsOf(o.db.calls).filter(isLinesRead)).toEqual([])
  })
})

describe("що дістає хук", () => {
  it("зміна: надіслане поверх збереженого за ключем", async () => {
    const o = await ran(
      update({
        values: { note: null },
        tabularSections: {
          lines: [
            { ref: NEW, price: null },
            { ref: LINE.toUpperCase(), goods: REF },
          ],
        },
      }),
      async ({ candidate, stored }) => {
        expect(stored!.values).toEqual({ code: "A", company: COMPANY })
        expect(candidate.values).toEqual({ ...stored!.values, note: null })
        // Порядок — чернетки. Новому рядку — сталі типові, як дасть ядро; чого
        // не названо й типового не має, того ключа немає.
        expect(await candidate.rows("lines")).toEqual([
          { ref: NEW, qty: 1, price: null },
          {
            ...{ ref: LINE, qty: 2, price: 10, memo: null },
            goods: REF.toLowerCase(),
          },
        ])
        // Ціна в кандидаті — ще попереднього товару: видно це лише звідси
        expect(await stored!.rows("lines")).toEqual([
          { ref: LINE, qty: 2, price: 10, goods: OTHER, memo: null },
        ])
      }
    )
    await o.result
  })

  it("створення: сталі типові значення під чернеткою", async () => {
    const o = await ran(
      {
        ...{ action: "create", object: ORDER, id: ID },
        values: { company: COMPANY, count: 5 },
        tabularSections: { lines: [{ ref: NEW, qty: 4 }] },
      },
      async ({ candidate }) => {
        expect(candidate.values).toEqual({
          ...{ code: "NEW", company: COMPANY, count: 5 },
        })
        expect(await candidate.rows("lines")).toEqual([{ ref: NEW, qty: 4 }])
      }
    )
    await o.result
  })

  it.each<Operation>([
    { action: "markDeletion", object: PAGE, id: ID, mark: true },
    { action: "publish", object: PAGE, id: ID, expectedVersion: 3 },
    { action: "unpublish", object: PAGE, id: ID, expectedVersion: 3 },
  ])("$action: кандидат дорівнює збереженому", async (op) => {
    let seen: Seen | undefined
    const { runtime } = await setup(undefined, {
      catalog: pageCatalog,
      objectModules: {
        "Catalog.Page": {
          beforeWrite(args: Args) {
            seen = args as unknown as Seen
            return args.draft
          },
        },
      },
    })
    await runtime.run(session, { expectedVersion: 1, ...op } as Operation)
    expect(seen!.stored!.values).toMatchObject({ code: "A", company: COMPANY })
    expect(seen!.candidate.values).toEqual(seen!.stored!.values)
  })

  it("корінь скоупу й членство творця: кожен зі своїм кандидатом", async () => {
    const seen: Record<string, State> = {}
    const keep = (name: string): ObjectModule<object> => ({
      beforeWrite(args) {
        expect(args.stored).toBeUndefined()
        seen[name] = args.candidate as unknown as State
        return args.draft
      },
    })
    const { runtime } = await setup(undefined, {
      catalog: rootCatalog,
      objectModules: {
        "Catalog.Organization": keep("root"),
        "Catalog.OrgMember": keep("member"),
      },
    })
    // Відповідь ядра кореня фікстура не дає: хуки вже відпрацювали
    await runtime.run(session, createOrganization).catch(() => undefined)
    expect(seen.root!.values).toEqual({ code: "A" })
    expect(seen.member!.values).toEqual({ title: "T" })
  })
})

describe("копії й час життя", () => {
  it("змінене на місці запису не міняє й наступному запиту не видне", async () => {
    const given = { code: "B" }
    const o = await ran(
      update({
        values: given,
        tabularSections: { lines: [{ ref: LINE, qty: 7 }] },
      }),
      async ({ candidate, stored }) => {
        candidate.values.code = "HACK"
        stored!.values.code = "HACK"
        const rows = (await candidate.rows("lines")) as Rows
        rows[0]!.qty = 99
        rows.length = 0
        expect(await candidate.rows("lines")).toMatchObject([{ qty: 7 }])
      }
    )
    await o.result
    const save = (o.db.calls as { text?: string; params?: string[] }[]).find(
      ({ text }) => text?.includes('"order_save"')
    )
    expect(JSON.parse(save!.params![0]!)).toEqual({
      ...{ id: ID, code: "B" },
      tabular: { sample_lines: [{ id: LINE, qty: 7 }] },
    })
  })

  it("чернетка, змінена до запиту рядків, кандидата не міняє", async () => {
    const o = await ran(
      update({ tabularSections: { lines: [{ ref: LINE, qty: 7 }] } }),
      async ({ candidate, draft }) => {
        draft.tabularSections!.lines![0]!.qty = 99
        expect(await candidate.rows("lines")).toMatchObject([{ qty: 7 }])
      }
    )
    await o.result
  })

  it("після свого хука `rows` не діє", async () => {
    let late: State | undefined
    const o = await ran(update(), ({ candidate }) => {
      late = candidate
    })
    await o.result
    await expect(late!.rows("lines")).rejects.toMatchObject({
      error: { code: "command.internal" },
    })
    expect(textsOf(o.db.calls).filter(isLinesRead)).toEqual([])
  })

  it("невідома ТЧ — дефект хука, а журнал каже, які є", async () => {
    const o = await ran(update(), ({ candidate }) => candidate.rows("linez"))
    expect(await failureOf(o.result)).toMatchObject({
      code: "command.internal",
    })
    expect(JSON.stringify(recordsOf(o.log))).toContain(
      "candidate-section-unknown"
    )
  })
})

it("id приходять малими за типом реквізиту, текст лишається", async () => {
  const text = REF
  const o = await ran(
    update({
      id: "ABCDEFAB-1111-4111-8111-111111111111",
      values: {
        ...{ note: text, owner: REF, link: REF, status: "Open" },
        subject: { type: "Catalog.Project", id: REF },
      },
      tabularSections: { lines: [{ ref: NEW.toUpperCase(), memo: text }] },
    }),
    ({ ctx, candidate }) => {
      expect(ctx.id).toBe("abcdefab-1111-4111-8111-111111111111")
      expect(candidate.values).toMatchObject({ owner: REF.toLowerCase() })
    }
  )
  await o.result.catch(() => undefined)
  const low = REF.toLowerCase()
  expect(o.draft()).toEqual({
    values: {
      ...{ note: text, owner: low, link: low, status: "Open" },
      subject: { type: "Catalog.Project", id: low },
    },
    tabularSections: { lines: [{ ref: NEW, memo: text }] },
  })
})

describe("`ctx.read` бере довгі переліки й більше груп", () => {
  const many = (n: number) => Array.from({ length: n }, () => OTHER)
  const query = (attribute: string, value: unknown[]) => ({
    object: ORDER,
    where: { attribute, op: "in" as const, value },
    limit: 5_000,
  })

  it("5 000 id одним оператором; той самий запит ззовні — відмова", async () => {
    const o = await ran(
      update(),
      ({ ctx }) => ctx.read(query("link", many(5_000))),
      (text, params) =>
        text.includes("ANY(ARRAY[") && !text.includes("missing")
          ? { rows: [] }
          : answers(text, params)
    )
    await o.result
    expect(
      (o.db.calls as { params?: unknown[] }[]).some(
        ({ params }) => (params?.length ?? 0) >= 5_000
      )
    ).toBe(true)
    expect(
      await failureOf(
        o.runtime.read(session, { ...query("link", many(201)), limit: 1 })
      )
    ).toMatchObject({ code: "command.invalid", path: "where.value" })
  })

  // Мутації: межа входу одна на всіх; у журналі немає межі груп.
  it("групи: з мережі 1 000, у хуку 5 000, одна понад межу — відмова", async () => {
    const query = { object: ORDER, groupBy: [{ attribute: "code" }] }
    const answered = (n: number) =>
      ran(
        update(),
        async ({ ctx }) => {
          expect((await ctx.read(query)).groups).toHaveLength(n)
        },
        (text, params) =>
          text.includes(" AS key,")
            ? {
                rows: Array.from({ length: n }, (_, i) => ({
                  key: JSON.stringify({ code: `c${i}` }),
                  n: "1",
                })),
              }
            : answers(text, params)
      )
    const refused = {
      ...{ code: "command.invalid", path: "groupBy" },
      reason: "too-many-groups",
    }

    const small = await answered(1_001)
    await small.result
    expect(await failureOf(small.runtime.read(session, query))).toMatchObject(
      refused
    )
    await (
      await answered(5_000)
    ).result
    const big = await answered(5_001)
    expect(await failureOf(big.result)).toMatchObject(refused)
    expect(JSON.stringify(recordsOf(big.log))).toContain("up to 5000 groups")
  })

  it("поліморфне посилання лишається при 200", async () => {
    const pairs = Array.from({ length: 201 }, () => ({
      ...{ type: "Catalog.Project", id: OTHER },
    }))
    const o = await ran(update(), ({ ctx }) =>
      ctx.read(query("subject", pairs))
    )
    expect(await failureOf(o.result)).toMatchObject({
      ...{ code: "command.invalid", path: "where.value" },
    })
    // Меншої межі пари застосунок не вгадав би: код відмови її не називає
    expect(JSON.stringify(recordsOf(o.log))).toContain(
      "200 for a polymorphic reference"
    )
  })
})
