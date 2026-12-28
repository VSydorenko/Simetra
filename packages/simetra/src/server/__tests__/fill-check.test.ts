import {
  PROBLEMS_MAX,
  runtimeCatalogSchema,
  type HookContext,
  type ObjectModule,
  type Operation,
  type Problem,
  type RuntimeAttribute,
  type RuntimeObject,
  type RuntimeSection,
  type StandardAction,
} from "simetra/model"
import { inspect } from "node:util"
import { describe, expect, it } from "vitest"
import { fullSink } from "./diagnostics-support"
import { failureOf } from "./fake-database"
import {
  COMPANY,
  ID,
  OTHER,
  attributeOf,
  catalog,
  commandObject,
  rootCatalog,
  sample,
} from "./fixtures"
import {
  CLIENT,
  createOrganization,
  session,
  setup,
  type Override,
} from "./harness"

/*
 * Крок перевірки перед ядром (#1256): що назвали, на якому місці й скільки
 * операторів це коштувало. Чи збігається порожнє з умовою бази й чи право
 * судять раніше, доводять DB-тести.
 */

const L1 = "aaaaaaaa-1111-4111-8111-111111111111"
const L2 = "aaaaaaaa-2222-4222-8222-222222222222"
const NEW = "aaaaaaaa-3333-4333-8333-333333333333"
const NEWER = "aaaaaaaa-4444-4444-8444-444444444444"

const declared = (n: number) =>
  `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, "0")}`
let ids = 0
const text = (name: string, over: Partial<RuntimeAttribute> = {}) => ({
  ...attributeOf("note"),
  id: declared(++ids),
  name,
  column: name,
  ...over,
})
const flag = (name: string, owner: string, logical = name) => ({
  ...attributeOf("flag"),
  id: `${owner}#${logical}`,
  name,
  column: name,
  insert: logical === "isFolder",
  update: false,
})
const company = {
  ...attributeOf("link"),
  name: "company",
  column: "company_id",
  update: false,
  required: true,
}
const [lines] = sample.tabularSections as [RuntimeSection]
const linesWith = (attributes: object[]) =>
  [{ ...lines, attributes }] as RuntimeSection[]

const target = (table: string, fn: string, context: StandardAction) => ({
  function: { schema: "public", name: `${table}_${fn}` },
  context,
})

const DOC_ID = "cccccccc-0000-4000-8000-000000000001"
const DOC = { kind: "Document" as const, name: "Bill" }
const bill: RuntimeObject = {
  ...commandObject({
    id: DOC_ID,
    name: "Bill",
    table: "bill",
    attributes: [
      company,
      text("title", { required: true }),
      text("contract", { requiredOnPost: true }),
      text("memo"),
      text("numbered", { required: true, autonumber: true }),
      text("handled", { required: true, filledByHandler: true }),
      text("stamped", { requiredOnPost: true, filledByDefault: true }),
      flag("posted", DOC_ID),
      flag("deletionMark", DOC_ID),
    ],
    tabularSections: linesWith([
      text("goods", { required: true }),
      text("price", { requiredOnPost: true }),
      text("unit", { required: true, filledByDefault: true }),
      text("remark"),
    ]),
    operations: {
      create: target("bill", "save", "create"),
      update: target("bill", "save", "update"),
      markDeletion: target("bill", "mark_deletion", "markDeletion"),
      post: {
        ...target("bill", "post", "post"),
        recorderForeignKeys: [],
        registers: [],
      },
      unpost: {
        ...target("bill", "unpost", "unpost"),
        reopen: target("bill", "reopen", "unpost"),
      },
    },
  }),
  kind: "Document",
}
const WARE_ID = "cccccccc-0000-4000-8000-000000000002"
const WARE = { kind: "Catalog" as const, name: "Ware" }
const ware = commandObject({
  id: WARE_ID,
  name: "Ware",
  table: "ware",
  attributes: [
    company,
    flag("isFolder", WARE_ID),
    text("title", { required: true }),
    text("sku", { requiredForItem: true }),
    {
      ...text("fileName", { required: true }),
      id: `${WARE_ID}#fileName`,
    },
  ],
  tabularSections: linesWith([
    text("goods", { required: true }),
    text("unit", { required: true, defaultValue: "pc" }),
    text("remark"),
  ]),
})
const world = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [...catalog.objects, bill, ware],
})

interface State {
  version?: number
  row?: object
  lines?: Record<string, unknown>[]
}
const line = (id: string, over: object = {}) => ({
  ...{ id, parent_id: ID, line_number: 1 },
  ...{ goods: "g", price: "1", unit: "u", remark: null, ...over },
})

/** База з одним рядком: ядра піднімають версію, проведення — ознаку. */
const baseOf = ({
  version = 3,
  row = {},
  lines = [],
}: State = {}): Override => {
  const stored = {
    ...{ id: ID, company_id: COMPANY, title: "t", contract: "c", memo: null },
    ...{ numbered: "1", handled: "h", stamped: "s" },
    ...{ posted: false, deletionMark: false },
    ...{ sku: "s", isFolder: false, fileName: "f" },
    ...row,
  }
  let now = version
  return (sql) => {
    if (sql.includes(" AS missing "))
      return { rows: [{ version: String(now), missing: null }] }
    if (sql.includes("::text AS tabular"))
      return {
        rows: [
          {
            row: JSON.stringify({ ...stored, version: now }),
            tabular: JSON.stringify({ sample_lines: lines }),
          },
        ],
      }
    const core = /"(?:bill|ware)_(\w+)"\(/.exec(sql)?.[1]
    if (core === undefined || !sql.endsWith(" AS r")) return undefined
    if (core !== "lock") now++
    if (core === "reopen" || core === "unpost") stored.posted = false
    if (core === "post") stored.posted = true
    return { rows: [{ r: JSON.stringify({ ...stored, version: now }) }] }
  }
}

type Check = NonNullable<ObjectModule<object>["fillCheck"]>
type Args = Parameters<Check>[0]
const checking = (fillCheck: (args: Args) => unknown, rest: object = {}) => ({
  "Document.Bill": { fillCheck: fillCheck as Check, ...rest },
})

async function ran(
  input: Operation | Operation[],
  state?: State,
  objectModules: Record<string, ObjectModule<object>> = {},
  answer = baseOf(state),
  source = world
) {
  const sink = fullSink()
  const { db, runtime } = await setup(answer, {
    catalog: source,
    objectModules,
    diagnostics: sink,
  })
  sink.mockClear()
  const error = await runtime.run(session, input).then(
    () => undefined,
    (e: unknown) => failureOf(Promise.reject(e as Error))
  )
  const texts = (db.calls as { text?: string }[]).flatMap((c) => c.text ?? [])
  const records = sink.mock.calls.flatMap(([r]) => r)
  return {
    error,
    problems: error?.problems,
    /** Кроки фаз: функції бази й читання рядків, за порядком. */
    steps: texts.flatMap((sql) =>
      sql.includes("::text AS tabular")
        ? ["read"]
        : (/"(?:bill|ware|client)_(\w+)"\(/.exec(sql)?.[1] ?? [])
    ),
    events: records.map(({ event }) => event),
    causes: records.flatMap(({ cause }) =>
      cause === undefined ? [] : [cause]
    ),
  }
}

const own = { id: ID, expectedVersion: 3 }
const create = (over: object = {}, sent?: object[], object: object = DOC) =>
  ({
    ...{ action: "create", object, id: ID },
    values: { company: COMPANY, title: "t", ...over },
    ...(sent === undefined ? {} : { tabularSections: { lines: sent } }),
  }) as Operation
const update = (over: object = {}, sent?: object[], object: object = DOC) =>
  ({
    ...{ action: "update", object, ...own },
    ...(Object.keys(over).length === 0 ? {} : { values: over }),
    ...(sent === undefined ? {} : { tabularSections: { lines: sent } }),
  }) as Operation
const act = (action: string, over: object = {}) =>
  ({ action, object: DOC, id: ID, ...over }) as Operation
const post = act("post", { expectedVersion: 3 })
/** `post` далі в пакеті: версію несе ланцюг. */
const thenPost = act("post")
const wareNew = (over: object = {}, sent?: object[]) =>
  create({ sku: "s", fileName: "f", ...over }, sent, WARE)

const required = (path: string): Problem => ({ code: "fill.required", path })
const onPost = (path: string): Problem => ({
  code: "fill.required-on-post",
  path,
})

describe("a write that lacks nothing", () => {
  // Число операторів — те саме, що й до перевірки; дорожчає лише окремий `post`.
  it.each<[string, Operation | Operation[], string[], State?]>([
    ["create", create({ contract: "c" }, [{ ref: L1, goods: "g" }]), ["save"]],
    ["create of a catalog", wareNew({}, [{ ref: L1, goods: "g" }]), ["save"]],
    ["update of a catalog", update({ title: "x" }, undefined, WARE), ["save"]],
    [
      "update of a catalog with its line",
      update({}, [{ ref: L1, goods: "g" }], WARE),
      ["save"],
    ],
    ["update of a draft", update({ memo: null }), ["lock", "save"]],
    [
      "update of a draft with a line",
      update({}, [{ ref: L1, goods: "g" }]),
      ["lock", "save"],
    ],
    [
      "create and post",
      [
        create({ contract: "c" }, [{ ref: L1, goods: "g", price: "1" }]),
        thenPost,
      ],
      ["save", "post"],
    ],
    [
      "update and post, the section sent whole",
      [update({ memo: "x" }, [{ ref: L1, goods: "g", price: "1" }]), thenPost],
      ["lock", "save", "post"],
    ],
    // ТЧ не надіслано, а проведення її вимагає: одне читання.
    [
      "update and post, the section not sent",
      [update({ memo: "x" }), thenPost],
      ["lock", "read", "save", "post"],
      { lines: [line(L1)] },
    ],
    ["a separate post", post, ["lock", "read", "post"], { lines: [line(L1)] }],
  ])("%s", async (_, input, steps, state) => {
    const o = await ran(input, state)
    expect(o.error).toBeUndefined()
    expect(o.steps).toEqual(steps)
  })

  it("the rows are read once for beforeWrite, the platform and fillCheck", async () => {
    const o = await ran(
      [update({ memo: "x" }), thenPost],
      { lines: [line(L1)] },
      {
        "Document.Bill": {
          async beforeWrite({ draft, stored }) {
            await stored!.rows("lines")
            return draft
          },
          async fillCheck({ candidate, stored }) {
            await Promise.all([candidate.rows("lines"), stored!.rows("lines")])
            return []
          },
        },
      }
    )
    expect(o.error).toBeUndefined()
    expect(o.steps).toEqual(["lock", "read", "save", "post"])
  })
})

describe("what the platform names", () => {
  it("everything at once, in the order of the catalog", async () => {
    const o = await ran([
      create({ title: " ", contract: null }, [
        { ref: L1, goods: "g", price: null },
        { ref: L2, price: " " },
      ]),
      thenPost,
    ])
    expect(o.error).toEqual({
      code: "command.rejected",
      reason: "fill.required",
      object: DOC,
      operation: "create",
      problems: [
        required("title"),
        onPost("contract"),
        onPost("lines.0.price"),
        required("lines.1.goods"),
        onPost("lines.1.price"),
      ],
      fate: "not_applied",
    })
    // Ядро не йшло, а право суджено.
    expect(o.steps).toEqual(["admit"])
  })

  it.each<[string, Operation, Problem[] | undefined, State?]>([
    [
      "a draft lacks nothing for posting",
      create({ contract: null }),
      undefined,
    ],
    [
      "an absent key of a new row",
      create({ title: undefined }),
      [required("title")],
    ],
    [
      "an existing line without the cell the database has",
      update({}, [{ ref: L1, remark: "x" }], WARE),
      undefined,
      {
        lines: [
          { id: L1, parent_id: ID, line_number: 1, goods: "g", unit: "u" },
        ],
      },
    ],
    [
      "a new line without it",
      update({}, [{ ref: L1, goods: "g" }, { ref: NEW }], WARE),
      [required("lines.1.goods")],
    ],
    // Що дасть база: номер, обробник, типове значення, якого не названо.
    [
      "a number and a column of a handler, also null",
      update({ numbered: null, handled: null }),
      undefined,
    ],
    [
      "a default of the database, named null",
      create({}, [{ ref: L1, goods: "g", unit: null }]),
      [required("lines.0.unit")],
    ],
    [
      "null of an item",
      update({ sku: null }, undefined, WARE),
      [required("sku")],
    ],
    [
      "null of a stored folder",
      update({ sku: null }, undefined, WARE),
      undefined,
      { row: { isFolder: true, sku: null } },
    ],
    ["a new folder", wareNew({ isFolder: true, sku: undefined }), undefined],
    [
      "a blank text of a standard attribute, as the database stores it",
      wareNew({ fileName: " " }),
      undefined,
    ],
    [
      "null of a standard attribute",
      wareNew({ fileName: null }),
      [required("fileName")],
    ],
  ])("%s", async (_, input, problems, state) => {
    const op = structuredClone(input) as Operation & {
      values?: Record<string, unknown>
    }
    for (const [name, value] of Object.entries(op.values ?? {}))
      if (value === undefined) delete op.values![name]
    const o = await ran(op, state)
    expect(o.problems).toEqual(problems)
    // Інша відмова теж не має переліку, тож вдалий запис — окремо.
    if (problems === undefined) expect(o.error).toBeUndefined()
  })

  // Про скоуп каже вхід, а після хука — ядро: без нього права не судили б.
  it("the scope a hook dropped is left to the kernel", async () => {
    const o = await ran(create(), undefined, {
      "Document.Bill": { beforeWrite: () => ({ values: { title: "t" } }) },
    })
    expect(o.error).toBeUndefined()
    expect(o.steps).toEqual(["admit", "save"])
  })

  it("a refusal of the draft a hook returned comes first, as without the check", async () => {
    const o = await ran(update({ contract: null }), undefined, {
      "Document.Bill": {
        beforeWrite: () => ({
          values: { title: null },
          tabularSections: { lines: [{ ref: "x" }] },
        }),
        fillCheck: () => [{ code: "never-asked" }],
      },
    })
    expect(o.error).toEqual({
      code: "command.invalid",
      path: "lines.0.ref",
      pathKind: "attribute",
      object: DOC,
      fate: "not_applied",
    })
  })
})

// Порожнє обов'язкове, яке вже лежить у базі: за нього відповідає той запис, що
// його дав, а не кожен наступний.
describe("an update answers for what it gives", () => {
  const description = {
    ...text("description", { required: true, notNull: true }),
    ...{ id: `${WARE_ID}#description`, blankIsEmpty: true },
  }
  const source = runtimeCatalogSchema.parse({
    ...world,
    objects: world.objects.map((one) =>
      one.id === WARE_ID
        ? { ...one, attributes: [...one.attributes, description] }
        : one.id === DOC_ID
          ? {
              ...one,
              // Компілятор такої пари не дає: без неї мовчання перед
              // проведенням не видно.
              attributes: one.attributes.map((a) =>
                a.name === "title" ? { ...a, requiredOnPost: true } : a
              ),
            }
          : one
    ),
  })
  const judged = (
    input: Operation | Operation[],
    row: object,
    modules: Record<string, ObjectModule<object>> = {}
  ) => ran(input, undefined, modules, baseOf({ row }), source)
  const ofWare = (values: object) => update(values, undefined, WARE)
  // Усе, що запис бере: решту кандидата (скоуп, ознаки) вхід відхилив би.
  const whole: ObjectModule<object> = {
    beforeWrite: ({ draft, candidate }) => {
      const { title, sku, fileName, description } = candidate.values as Record<
        string,
        unknown
      >
      return { ...draft, values: { title, sku, fileName, description } }
    },
  }
  const erasing = (given: unknown): ObjectModule<object> => ({
    beforeWrite: ({ draft }) => ({
      ...draft,
      values: { ...draft.values, description: given },
    }),
  })
  const checkOnly: ObjectModule<object> = { fillCheck: () => [] }
  const lacking = [required("description")]

  it.each<
    [string, object, string, ObjectModule<object> | undefined, Problem[]?]
  >([
    ["another attribute", { title: "x" }, "", undefined],
    ["another attribute, under a lock", { title: "x" }, "", checkOnly],
    ["a hook that returns the whole candidate", { title: "x" }, "", whole],
    ["the same over blanks", { title: "x" }, "  ", whole],
    ["the empty one, named", { description: "" }, "", undefined, lacking],
    ["the same through the hook", { description: "" }, "", whole, lacking],
    ["null", { description: null }, "a", undefined, lacking],
    ["blanks", { description: " \t" }, "a", undefined, lacking],
    ["what a hook erased", { title: "x" }, "a", erasing(""), lacking],
    ["what a hook filled", { description: "" }, "", erasing("b")],
  ])("%s", async (_, values, stored, module, problems) => {
    const o = await judged(
      ofWare(values),
      { description: stored },
      module === undefined ? {} : { "Catalog.Ware": module }
    )
    expect(o.problems).toEqual(problems)
    if (problems === undefined) expect(o.error).toBeUndefined()
  })

  it("a new row answers for everything", async () => {
    for (const over of [{}, { description: null }, { description: " " }])
      expect((await judged(wareNew(over), {})).problems).toEqual(lacking)
    expect(
      (await judged(wareNew({ description: "a" }), {})).error
    ).toBeUndefined()
  })

  it.each<[string, Operation | Operation[], Problem[]?]>([
    ["a draft keeps it", update({ memo: "x" })],
    ["named, the write refuses", update({ title: null }), [required("title")]],
    [
      "posting judges it, though the update did not touch it",
      [update({ memo: "x" }), thenPost],
      [onPost("title")],
    ],
    ["and so does a separate post", post, [onPost("title")]],
  ])("required both ways: %s", async (_, input, problems) => {
    const o = await judged(input, { title: null })
    expect(o.problems).toEqual(problems)
    if (problems === undefined) expect(o.error).toBeUndefined()
  })
})

describe("forPosting", () => {
  /** `true`/`false` кожного виклику `fillCheck`. */
  const asked = async (input: Operation | Operation[], state?: State) => {
    const seen: boolean[] = []
    const o = await ran(
      input,
      { lines: [line(L1)], ...state },
      checking(({ forPosting }) => {
        seen.push(forPosting)
        return []
      })
    )
    return { seen, ...o }
  }
  const posted = { row: { posted: true } }
  const marked = { row: { deletionMark: true } }

  it.each<[string, Operation | Operation[], boolean[], State?]>([
    ["create", create(), [false]],
    ["update of a draft", update({ memo: "x" }), [false]],
    ["post", post, [true]],
    ["create, post", [create({ contract: "c" }), thenPost], [true]],
    // Раз на пакет: вдруге `post` того самого не питає.
    ["update, post", [update({ memo: "x" }), thenPost], [true]],
    ["update of a posted document", update({ memo: "x" }), [true], posted],
    [
      "update, update of a posted document",
      [update({ memo: "x" }), update({ memo: "y" })].map((op, i) =>
        i === 0 ? op : ({ ...op, expectedVersion: undefined } as Operation)
      ),
      [false, true],
      posted,
    ],
    // Раннє ще може доповнити наступна зміна.
    [
      "create, update, post",
      [create(), act("update", { values: { contract: "c" } }), thenPost],
      [false, true],
    ],
    [
      "update, update, post",
      [
        update({ memo: "x" }),
        act("update", { values: { memo: "y" } }),
        thenPost,
      ],
      [false, true],
    ],
    [
      "update, update, post of a posted document",
      [
        update({ memo: "x" }),
        act("update", { values: { memo: "y" } }),
        thenPost,
      ],
      [false, true],
      posted,
    ],
    // Зняття позначки документа не доповнює.
    [
      "update, unmark, post",
      [update({ memo: "x" }), act("markDeletion", { mark: false }), thenPost],
      [true],
    ],
    [
      "update of a posted document, post",
      [update({ memo: "x" }), thenPost],
      [true],
      posted,
    ],
    [
      "update, unmark, post of a marked document",
      [update({ memo: "x" }), act("markDeletion", { mark: false }), thenPost],
      [false],
      marked,
    ],
    ["post of a posted document", post, [], posted],
    ["post of a marked document", post, [], marked],
    [
      "update, post of a marked document",
      [update({ memo: "x" }), thenPost],
      [false],
      marked,
    ],
    // Перевірка діє на одне проведення: між ним і другим документ міняли.
    [
      "update, post, unpost, post",
      [update({ memo: "x" }), thenPost, act("unpost"), thenPost],
      [true, true],
    ],
    [
      "unpost, post",
      [act("unpost", { expectedVersion: 3 }), thenPost],
      [true],
      posted,
    ],
  ])("%s", async (_, input, seen, state) => {
    const ops = (Array.isArray(input) ? input : [input]).map(
      (op) =>
        Object.fromEntries(
          Object.entries(op).filter(([, v]) => v !== undefined)
        ) as Operation
    )
    const o = await asked(ops, state)
    expect(o.error).toBeUndefined()
    expect(o.seen).toEqual(seen)
  })

  it.each<[string, Operation | Operation[], Problem[] | undefined, State]>([
    ["post", post, [onPost("contract")], {}],
    [
      "update, post",
      [update({ memo: "x" }), thenPost],
      [onPost("contract")],
      {},
    ],
    [
      "update of a posted one",
      update({ memo: "x" }),
      [onPost("contract")],
      posted,
    ],
    ["update of a draft", update({ memo: "x" }), undefined, {}],
    // Про стан каже ядро, а не перелік полів.
    ["post of a posted one", post, undefined, posted],
    ["post of a marked one", post, undefined, marked],
    [
      "update, post of a marked one",
      [update({ memo: "x" }), thenPost],
      undefined,
      marked,
    ],
  ])("the platform asks for posting: %s", async (_, input, problems, state) => {
    const o = await ran(input, { row: { contract: " ", ...state.row } })
    expect(o.problems).toEqual(problems)
  })

  it("a separate post has no exception: what is empty in the row is empty", async () => {
    const o = await ran(post, { row: { stamped: null } })
    expect(o.problems).toEqual([onPost("stamped")])
    expect(o.steps).toEqual(["lock", "read"])
  })
})

describe("the number of a row", () => {
  const goods = (...list: string[]) => list.map((ref) => ({ ref, goods: "g" }))
  /** Проблема клітинки рядка `key`, на яку вказує `candidate`. */
  const about = (...keys: string[]) =>
    checking(async ({ candidate }) => {
      const rows = (await candidate.rows("lines")) as { ref: string }[]
      return keys.map((key) => ({
        code: "bad-price",
        path: `lines.${rows.findIndex(({ ref }) => ref === key)}.price`,
      }))
    })["Document.Bill"]
  const bad = (path: string) => ({ code: "bad-price", path })

  it("is that of the sent row, though beforeWrite moved and added rows", async () => {
    const o = await ran(update({}, goods(L1, L2)), undefined, {
      "Document.Bill": {
        ...about(L1, L2, NEW),
        beforeWrite: () => ({
          tabularSections: { lines: goods(NEW, L2.toUpperCase(), L1) },
        }),
      },
    })
    expect(o.problems).toEqual([
      bad("lines.0.price"),
      bad("lines.1.price"),
      // Рядок додав хук: людина його не бачила.
      bad("lines"),
    ])
  })

  it("the platform counts by the same rule, and equal ones are one", async () => {
    const o = await ran(create({}, goods(L1)), undefined, {
      "Document.Bill": {
        beforeWrite: ({ draft }) => ({
          ...draft,
          tabularSections: {
            lines: [{ ref: NEW }, { ref: NEWER }, { ref: L1, goods: null }],
          },
        }),
      },
    })
    expect(o.problems).toEqual([required("lines"), required("lines.0.goods")])
  })

  const fields = {
    ...update({ memo: "x" }),
    expectedValues: { memo: null },
  } as Operation
  it.each<[string, Operation, number, string]>([
    ["the same version", fields, 3, "lines.1.price"],
    // Чужий рядок став би на місце того, який бачить людина.
    ["another version", fields, 4, "lines"],
    ["a separate post", post, 3, "lines.1.price"],
  ])("of a section not sent: %s", async (_, input, version, path) => {
    const o = await ran(
      input,
      { version, lines: [line(L1), line(L2)] },
      { "Document.Bill": about(L2) }
    )
    expect(o.problems).toEqual([bad(path)])
  })

  it("of a section only the hook gave: that of the stored row", async () => {
    const o = await ran(
      update({ memo: "x" }),
      { lines: [line(L1), line(L2)] },
      {
        "Document.Bill": {
          ...about(L1, NEW),
          beforeWrite: ({ draft }) => ({
            ...draft,
            tabularSections: { lines: goods(NEW, L2, L1) },
          }),
        },
      }
    )
    expect(o.problems).toEqual([bad("lines.0.price"), bad("lines")])
  })
})

describe("fillCheck", () => {
  const message = { uk: "Вкажіть договір", en: "Choose a contract" }

  it("adds to what the platform found; its words replace those of the same place", async () => {
    const o = await ran(
      post,
      { row: { contract: null }, lines: [line(L1, { price: null })] },
      checking(({ candidate }) => {
        expect(candidate.values).toMatchObject({ contract: null })
        return [
          { code: "contract-missing", path: "contract", message },
          // Без слів — другим рядком поряд.
          { code: "price-missing", path: "lines.0.price" },
          { code: "closed" },
        ]
      })
    )
    expect(o.error).toMatchObject({ reason: "fill.required-on-post" })
    expect(o.problems).toEqual([
      onPost("lines.0.price"),
      { code: "contract-missing", path: "contract", message },
      { code: "price-missing", path: "lines.0.price" },
      { code: "closed" },
    ])
  })

  it.each([
    [PROBLEMS_MAX, undefined],
    [PROBLEMS_MAX + 1, true],
  ])("%i problems: the cut is %s", async (count, cut) => {
    const o = await ran(
      create(),
      undefined,
      checking(() =>
        Array.from({ length: count }, (_, i) => ({ code: `rule-${i}` }))
      )
    )
    expect(o.problems).toHaveLength(100)
    expect(o.error!.problemsTruncated).toBe(cut)
  })

  it("sees the draft of beforeWrite, and nothing stored of a new row", async () => {
    let seen: Args | undefined
    const o = await ran(create(), undefined, {
      "Document.Bill": {
        beforeWrite: ({ draft }) => ({
          values: { ...draft.values, memo: "from the hook" },
        }),
        fillCheck(args) {
          seen = args
          return []
        },
      },
    })
    expect(o.steps).toEqual(["admit", "save"])
    expect(seen!.candidate.values).toMatchObject({ memo: "from the hook" })
    expect(seen!.stored).toBeUndefined()
    expect(Object.keys(seen!.ctx).sort()).toEqual([
      "at",
      "diagnose",
      "object",
      "read",
      "user",
    ])
  })

  it("does not run for a mark, unpost and delete", async () => {
    let calls = 0
    const module = checking(() => {
      calls++
      return []
    })
    for (const op of [
      act("markDeletion", { mark: true, expectedVersion: 3 }),
      act("unpost", { expectedVersion: 3 }),
    ])
      expect((await ran(op, undefined, module)).error).toBeUndefined()
    expect(calls).toBe(0)
  })

  it("no right: the check does not run", async () => {
    let calls = 0
    const noRight: Override = (sql, params) =>
      /_(lock|admit)"\(/.test(sql)
        ? {
            error: {
              code: "42501",
              message: "command.forbidden",
              detail: "no-right",
            },
          }
        : baseOf()(sql, params)
    for (const op of [create({ title: null }), update({ title: null }), post]) {
      const o = await ran(
        op,
        undefined,
        checking(() => {
          calls++
          return []
        }),
        noRight
      )
      expect(o.error).toMatchObject({
        code: "command.forbidden",
        reason: "no-right",
        operation: op.action,
      })
      expect(o.problems).toBeUndefined()
    }
    expect(calls).toBe(0)
  })

  it.each<[string, () => unknown, string]>([
    ["no array", () => undefined, "returned no array"],
    ["an object", () => ({ code: "a" }), "returned no array"],
    ["no problem object", () => ["a"], "a code it cannot send"],
    [
      "a code beyond the grammar",
      () => [{ code: "Ціна" }],
      "a code it cannot send",
    ],
    [
      "a code of the platform",
      () => [{ code: "fill.mine" }],
      "belong to the platform",
    ],
    ["an unknown key", () => [{ code: "a", place: "x" }], "the key place"],
    [
      "an unknown attribute",
      () => [{ code: "a", path: "ghost" }],
      "does not have",
    ],
    [
      "an unknown cell",
      () => [{ code: "a", path: "lines.0.ghost" }],
      "does not have",
    ],
    [
      "a row without a cell",
      () => [{ code: "a", path: "lines.0" }],
      "does not have",
    ],
    [
      "a row by a loose number",
      () => [{ code: "a", path: "lines.00.price" }],
      "does not have",
    ],
    [
      "a row beyond the candidate",
      () => [{ code: "a", path: "lines.1.price" }],
      "the row 1 of lines",
    ],
    [
      "a path that is no text",
      () => [{ code: "a", path: 1 }],
      "a path that is no text",
    ],
    [
      "a long message",
      () => [{ code: "a", message: { uk: "я".repeat(501) } }],
      "a message it cannot send",
    ],
    [
      "a getter that throws",
      () => [
        {
          get code() {
            throw new Error("getter")
          },
        },
      ],
      "getter",
    ],
    [
      "a bad one after a good one",
      () => [{ code: "good" }, { code: "a", path: "ghost" }],
      "problem 1",
    ],
  ])("%s is an anomaly of the hook, not a pass", async (_, answer, said) => {
    const o = await ran(post, { lines: [line(L1)] }, checking(answer))
    expect(o.error).toEqual({
      code: "command.internal",
      fate: "not_applied",
    })
    expect(o.steps).not.toContain("post")
    const cause = inspect(o.causes, { depth: 6 })
    expect(cause).toContain(said)
    expect(cause).not.toContain("я".repeat(501))
    expect(o.events).toContainEqual(
      expect.objectContaining({ name: "runtime.hook-error", object: DOC_ID })
    )
  })

  it("reads the answer once", async () => {
    let reads = 0
    const o = await ran(
      create(),
      undefined,
      checking(() => [
        {
          code: "a",
          get path() {
            return reads++ === 0 ? "memo" : "ghost"
          },
        },
      ])
    )
    expect(o.problems).toEqual([{ code: "a", path: "memo" }])
    expect(reads).toBe(1)
  })

  it("writes nothing, also through the ctx of an outer hook", async () => {
    let outer: HookContext | undefined
    const o = await ran(
      {
        action: "create",
        object: CLIENT,
        id: OTHER,
        values: { company: COMPANY },
      },
      undefined,
      {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            outer = ctx
            await ctx.run(create() as Parameters<HookContext["run"]>[0])
          },
        },
        ...checking(() => {
          outer!.afterCommit(() => undefined)
          return []
        }),
      }
    )
    expect(o.error).toMatchObject({ code: "command.internal" })
    expect(inspect(o.causes, { depth: 6 })).toContain("fill-check-reads")
  })
})

it("a phase of ctx.run gives no places and names its own object", async () => {
  const o = await ran(
    {
      action: "create",
      object: CLIENT,
      id: OTHER,
      values: { company: COMPANY },
    },
    undefined,
    {
      "Catalog.Client": {
        async onWrite({ ctx }) {
          await ctx.run(
            create({ title: null }, [{ ref: L1 }]) as Parameters<
              HookContext["run"]
            >[0]
          )
        },
      },
      ...checking(() => [
        { code: "closed", path: "memo", message: { uk: "Закрито" } },
      ]),
    }
  )
  expect(o.error).toEqual({
    code: "command.rejected",
    reason: "fill.required",
    object: DOC,
    operation: "create",
    problems: [
      { code: "fill.required" },
      { code: "closed", message: { uk: "Закрито" } },
    ],
    fate: "not_applied",
  })
})

it("the journal gets the first code and the count, no text and no place", async () => {
  const MARK = "Ромашка"
  const o = await ran(
    create({ title: null }),
    undefined,
    checking(() => [
      { code: "closed", path: "memo", message: { uk: MARK } },
      { code: "second-rule" },
    ])
  )
  expect(o.events).toContainEqual(
    expect.objectContaining({
      name: "runtime.call",
      code: "command.rejected",
      reason: "fill.required",
      object: DOC_ID,
      operation: "create",
      counts: { count: 3 },
    })
  )
  const said = JSON.stringify([o.events, o.causes])
  for (const secret of [MARK, "memo", "title", "second-rule"])
    expect(said).not.toContain(secret)
})

describe("a scope root", () => {
  const roots = async (objectModules: Record<string, ObjectModule<object>>) => {
    const { runtime, db } = await setup(undefined, {
      catalog: rootCatalog,
      objectModules,
    })
    const error = await failureOf(runtime.run(session, createOrganization))
    return {
      error,
      cores: (db.calls as { text?: string }[]).filter((c) =>
        c.text?.includes("_create_root")
      ),
    }
  }

  it("the root first, then the membership of its creator, each by its own object", async () => {
    const seen: string[] = []
    const member = {
      "Catalog.OrgMember": {
        fillCheck() {
          seen.push("member")
          return [{ code: "member-rule", path: "title" }]
        },
      },
    }
    const first = await roots({
      ...member,
      "Catalog.Organization": {
        fillCheck: () => [{ code: "root-rule", path: "code" }],
      },
    })
    expect(first.error).toMatchObject({
      object: { name: "Organization" },
      problems: [{ code: "root-rule", path: "code" }],
    })
    expect(seen).toEqual([])
    const second = await roots(member)
    expect(second.error).toMatchObject({
      object: { name: "OrgMember" },
      problems: [{ code: "member-rule", path: "title" }],
    })
    expect(second.cores).toEqual([])
  })
})
