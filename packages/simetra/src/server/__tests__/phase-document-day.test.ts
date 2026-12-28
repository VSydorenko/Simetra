import {
  runtimeCatalogSchema,
  type ObjectModule,
  type Operation,
  type RuntimeAttribute,
  type RuntimeObject,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { failureOf } from "./fake-database"
import {
  COMPANY,
  ID,
  OTHER,
  catalog,
  client,
  organization,
  rootCatalog,
} from "./fixtures"
import {
  CLIENT,
  CREATE_ROOT,
  MEMBER_ROW,
  ORGANIZATION,
  ROOT,
  SAVE,
  TICKET,
  call,
  context,
  generatedIds,
  session,
  setup,
  setupRoots,
  LOCK,
} from "./harness"

/**
 * Дата документа без часу в T3: день іде базі налаштуванням фази, а не в
 * `p_item`. Рівень unit: тут доводиться, що саме T3 шле ядру й що відхиляє до
 * бази; який момент ставить тригер, доводить DB-кейс.
 */

const DAY = "2026-12-25"
const MOMENT = "2026-12-24T10:15:00.123456Z"
const date: RuntimeAttribute = {
  name: "date",
  column: "date",
  pgType: "timestamp with time zone",
  castType: "timestamp with time zone",
  type: "DateTime",
  required: false,
  notNull: true,
  autotime: true,
  insert: true,
  update: true,
}
const dated = (o: RuntimeObject): RuntimeObject => ({
  ...o,
  attributes: [...o.attributes, date],
})
const documents = runtimeCatalogSchema.parse({
  ...catalog,
  objects: catalog.objects.map((o) => (o.name === client.name ? dated(o) : o)),
})

type Hook = NonNullable<ObjectModule<object>["beforeWrite"]>

const createOf = (values: Record<string, unknown>, id = ID) =>
  ({
    action: "create",
    object: CLIENT,
    id,
    values: { code: "A", company: COMPANY, ...values },
  }) satisfies Operation
const updateOf = (values: Record<string, unknown>) =>
  ({
    action: "update",
    object: CLIENT,
    id: ID,
    expectedVersion: 1,
    values,
  }) satisfies Operation

/** Рантайм, де «Клієнт» має дату; повертає лише контексти фаз і виклики ядер. */
async function sent(
  input: Operation | Operation[],
  hook?: Hook | ObjectModule<object>
) {
  const { db, runtime } = await setup(undefined, {
    catalog: documents,
    ...(hook === undefined
      ? {}
      : {
          objectModules: {
            "Catalog.Client":
              typeof hook === "function" ? { beforeWrite: hook } : hook,
          },
        }),
  })
  const failure = await runtime.run(session, input as Operation).then(
    () => undefined,
    (error: unknown) => failureOf(Promise.reject(error))
  )
  const phases = db.calls.filter(
    (c) =>
      "text" in c &&
      (c.text.includes("'simetra.command'") || c.text.endsWith("AS r"))
  )
  return { failure, phases }
}

const phaseOf = (
  action: "create" | "update",
  day: string,
  item: Record<string, unknown>,
  id = ID
) => [
  context(action, "client", id, "", day),
  call("client_save", SAVE, [
    JSON.stringify({ id, ...item }),
    action === "create" ? null : "1",
    null,
  ]),
]
/** Замок зміни з `beforeWrite`: дня він не несе — чернетки ще немає. */
const lockOf = (keys: string) => [
  context("update", "client", ID),
  call("client_lock", LOCK, ["update", ID, "1", null, keys]),
]
const created = (extra: Record<string, unknown>) => ({
  code: "A",
  company_id: COMPANY,
  ...extra,
})

const setDate =
  (value: unknown): Hook =>
  ({ draft }) => ({
    ...draft,
    values: { ...draft.values, date: value } as object,
  })
const dropDate: Hook = ({ draft }) => {
  const values = { ...(draft.values as Record<string, unknown>) }
  delete values.date
  return { ...draft, values }
}

describe("the date of a document in a phase", () => {
  it.each<[string, Operation, Hook | undefined, ReturnType<typeof phaseOf>]>([
    [
      "create with a day",
      createOf({ date: DAY }),
      undefined,
      phaseOf("create", DAY, created({ date: null })),
    ],
    [
      "create without a date",
      createOf({}),
      undefined,
      phaseOf("create", "", created({})),
    ],
    [
      "create with a moment",
      createOf({ date: MOMENT }),
      undefined,
      phaseOf("create", "", created({ date: MOMENT })),
    ],
    [
      "update with a day",
      updateOf({ date: DAY }),
      undefined,
      phaseOf("update", DAY, { date: null }),
    ],
    [
      "update without the date",
      updateOf({ code: "B" }),
      undefined,
      phaseOf("update", "", { code: "B" }),
    ],
    [
      "a hook gives a day instead of a moment",
      createOf({ date: MOMENT }),
      setDate(DAY),
      phaseOf("create", DAY, created({ date: null })),
    ],
    [
      "a hook gives a moment instead of a day",
      createOf({ date: DAY }),
      setDate(MOMENT),
      phaseOf("create", "", created({ date: MOMENT })),
    ],
    [
      "a hook removes the day of a create",
      createOf({ date: DAY }),
      dropDate,
      phaseOf("create", "", created({})),
    ],
    [
      "a hook removes the day of an update",
      updateOf({ code: "B", date: DAY }),
      dropDate,
      [
        ...lockOf('{"id","code","date"}'),
        ...phaseOf("update", "", { code: "B" }),
      ],
    ],
  ])("%s", async (_, operation, hook, phases) => {
    expect(await sent(operation, hook)).toEqual({ failure: undefined, phases })
  })

  it("the day of one document does not reach the next one of the batch", async () => {
    const { phases } = await sent([
      createOf({ date: DAY }),
      createOf({}, OTHER),
    ])
    expect(phases).toEqual([
      ...phaseOf("create", DAY, created({ date: null })),
      ...phaseOf("create", "", created({}), OTHER),
    ])
  })

  it("the day of a phase does not reach the phase of ctx.run", async () => {
    const { phases } = await sent(createOf({ date: DAY }), {
      async onWrite({ ctx }) {
        await ctx.run({
          action: "create",
          object: TICKET,
          id: OTHER,
          values: { code: "T", company: COMPANY },
        })
      },
    })
    expect(phases.slice(0, 2)).toEqual(
      phaseOf("create", DAY, created({ date: null }))
    )
    expect(phases[2]).toEqual(context("create", "ticket", OTHER, "", ""))
  })

  it("a hook sees the day the caller gave, not a moment", async () => {
    const seen: unknown[] = []
    await sent(createOf({ date: DAY }), ({ draft }) => {
      seen.push((draft.values as Record<string, unknown>).date)
      return draft
    })
    expect(seen).toEqual([DAY])
  })

  // `null` у дату ядра ставить лише T3: від викликача він на створенні мовчки
  // дав би сьогодні, а на зміні — помилку бази.
  it.each<[string, Operation, Hook | undefined]>([
    ["null in create", createOf({ date: null }), undefined],
    ["null in update", updateOf({ date: null }), undefined],
    ["a day that does not exist", createOf({ date: "2026-02-31" }), undefined],
    ["a word Postgres reads as a day", createOf({ date: "today" }), undefined],
    ["null from a hook", createOf({ date: DAY }), setDate(null)],
    [
      "a day that does not exist from a hook",
      updateOf({ date: DAY }),
      setDate("2026-02-31"),
    ],
  ])("%s is refused before the core", async (_, operation, hook) => {
    // Зміну з хуком спершу замикають: чернетку судять після хука.
    const locked = hook !== undefined && operation.action === "update"
    const { failure, phases } = await sent(operation, hook)
    expect(failure).toMatchObject({
      code: "command.invalid",
      path: "date",
      pathKind: "attribute",
      object: CLIENT,
    })
    expect(phases).toEqual(locked ? lockOf('{"id","date"}') : [])
  })

  it("a day in `expectedValues` is refused", async () => {
    const { failure, phases } = await sent({
      ...updateOf({ date: DAY }),
      expectedValues: { date: DAY },
    } as Operation)
    expect(failure).toMatchObject({
      code: "command.invalid",
      path: "expectedValues.date",
      pathKind: "expectedValues",
    })
    expect(phases).toEqual([])
  })

  // Коренем виду скоупу буває й документ: порожнє налаштування мовчки дало б
  // йому сьогодні замість названого дня.
  it.each([
    ["with a day", { date: DAY }, DAY, { date: null }],
    ["without a date", {}, "", {}],
  ])("a scope root %s", async (_, values, day, item) => {
    generatedIds(ROOT, MEMBER_ROW)
    const { db, runtime } = await setupRoots(undefined, {
      catalog: runtimeCatalogSchema.parse({
        ...rootCatalog,
        objects: rootCatalog.objects.map((o) =>
          o.id === organization.id ? dated(o) : o
        ),
      }),
    })
    await runtime.run(session, {
      action: "create",
      object: ORGANIZATION,
      values: { code: "A", ...values },
      creatorMember: { title: "T" },
    })
    expect(db.calls).toContainEqual(
      context("create", "organization", ROOT, "", day)
    )
    expect(db.calls).toContainEqual(
      call("organization_create_root", CREATE_ROOT, [
        JSON.stringify({ id: ROOT, code: "A", ...item }),
        JSON.stringify({ title: "T" }),
        MEMBER_ROW,
      ])
    )
  })
})
