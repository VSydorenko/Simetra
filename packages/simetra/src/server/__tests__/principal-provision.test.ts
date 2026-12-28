import {
  runtimeCatalogSchema,
  type HookContext,
  type Operation,
  type RuntimeAttribute,
  type RuntimeCatalog,
} from "simetra/model"
import { describe, expect, expectTypeOf, it, vi } from "vitest"
import { describeObject, summarizeObject } from "../agent/describe"
import { agentWriteRefusal } from "../agent/write-refusal"
import { createDataHandler } from "../data-handler"
import { fullSink, recordsOf } from "./diagnostics-support"
import { handlerRecorder, viewKeeping } from "./handler-recorder"
import type { RequestOrigin } from "../origin"
import { failureOf } from "./fake-database"
import { COMPANY, ID, commandObject, orgMember, rootCatalog } from "./fixtures"
import {
  CLIENT,
  COMMIT,
  EPOCH,
  OPEN,
  ORG_MEMBER,
  context,
  create,
  createCall,
  session,
  setup,
  type Override,
} from "./harness"

/**
 * Провізія службового користувача в T3 (спека принципалів §5.2): окрема фаза
 * за фактом каталогу, відмови до бази (І13, вхід рівня) і позиція `null`
 * глобального рівня (Р-ПМ1-9). Порт-фейк доводить оператори й те, що відмова
 * не відкриває з'єднання; SQL судять DB-тести.
 */

const MEMBER = "77777777-7777-4777-8777-777777777777"
const USER = "88888888-8888-4888-8888-888888888888"
const USERS_ID = "00000000-0000-4000-8000-000000000020"
const USERS = { kind: "Catalog" as const, name: "Users" }
const SAME_ORIGIN: RequestOrigin = {
  secFetchSite: "same-origin",
  origin: "https://app.example",
  expectedOrigin: "https://app.example",
}
const agentSession = { ...session, act: { sub: "agent-1" } }

const target = (table: string) => ({
  function: { schema: "public", name: `${table}_principal_provision` },
  context: "provisionPrincipal",
})

/** «Користувачі»: найменування до 20 символів і лише ядро провізії. */
const users = commandObject({
  id: USERS_ID,
  name: "Users",
  table: "users",
  scopeKindId: undefined,
  scopeColumn: undefined,
  signal: false,
  attributes: [
    {
      name: "description",
      column: "description",
      pgType: "text",
      castType: "text",
      type: "String",
      required: false,
      insert: true,
      update: true,
      maxLength: 20,
    },
  ],
  operations: { provisionPrincipal: target("users") },
})
/** Довідник членства: колонка користувача посилається на «Користувачів». */
const member = commandObject({
  ...orgMember,
  table: "org_member",
  attributes: orgMember.attributes.map((a): RuntimeAttribute =>
    a.name === "user"
      ? { ...a, ref: { object: USERS_ID, constraint: "org_member_user_fkey" } }
      : a
  ),
  operations: {
    ...orgMember.operations,
    provisionPrincipal: target("org_member"),
  },
})
const provisionCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...rootCatalog,
  objects: [
    ...rootCatalog.objects.map((o) => (o.id === orgMember.id ? member : o)),
    users,
  ],
})

const onMember = {
  action: "provisionPrincipal",
  object: ORG_MEMBER,
  id: MEMBER,
  user: USER,
  kind: "machine",
  description: "Robot",
} satisfies Operation
const onUsers = {
  action: "provisionPrincipal",
  object: USERS,
  id: USER,
  kind: "system",
  description: "Robot",
} satisfies Operation
const memberCall = {
  text: `SELECT "public"."org_member_principal_provision"($1::uuid, $2::uuid, $3::text, $4::text) AS r`,
  params: [MEMBER, USER, "machine", "Robot"],
}
const usersCall = {
  text: `SELECT "public"."users_principal_provision"($1::uuid, $2::text, $3::text) AS r`,
  params: [USER, "system", "Robot"],
}
const memberRow = {
  id: MEMBER,
  version: 2,
  org_id: COMPANY,
  user_id: USER,
  title: "Robot",
}

/** Відповідь ядра рівня скоупу: рядок і версія, яку застав його замок. */
const provisionAnswer = (row: object, previousVersion: number) => ({
  rows: [
    {
      r: JSON.stringify({ row, previousVersion: String(previousVersion) }),
    },
  ],
})

const provisioned: Override = (text) =>
  text.includes("org_member_principal_provision")
    ? provisionAnswer(memberRow, 1)
    : text.includes("users_principal_provision")
      ? { rows: [{ r: null }] }
      : undefined

const setupProvision = (
  override: Override = () => undefined,
  options: Parameters<typeof setup>[1] = {}
) =>
  setup((text, params) => override(text, params) ?? provisioned(text, params), {
    catalog: provisionCatalog,
    ...options,
  })

describe("the provision phase", () => {
  // Провізія рухає версію рядка учасника: наступна операція пакета над тим
  // самим учасником бере версію після провізії, а не версію створення.
  it("a later update of the same member in the batch takes the version after the provision", async () => {
    const saved = (id: string, version: number) => ({
      rows: [
        {
          r: JSON.stringify({ ...memberRow, id, version, user_id: null }),
        },
      ],
    })
    const { db, runtime } = await setupProvision((text, params) =>
      text.includes("org_member_save")
        ? saved(MEMBER, params[1] === null ? 1 : Number(params[1]) + 1)
        : undefined
    )
    const result = await runtime.run(session, [
      {
        action: "create",
        object: ORG_MEMBER,
        id: MEMBER,
        values: { org: COMPANY, title: "Robot" },
      },
      onMember,
      {
        action: "update",
        object: ORG_MEMBER,
        id: MEMBER,
        values: { title: "Robot 2" },
      },
    ])
    const versions = db.calls.flatMap((c) =>
      "text" in c && c.text.includes("org_member_save") ? [c.params[1]] : []
    )
    expect(versions).toEqual([null, "2"])
    expect(result.changes.map((c) => [c.operation, c.version])).toEqual([
      ["create", 1],
      ["update", 2],
      ["update", 3],
    ])
  })

  // Рядок учасника між операціями пакета змінив хук (`onWrite`
  // іншого об'єкта). Рядок бази тут справжній: версію він рухає сам і чужу
  // відмовляє, як ядро, тож зміна хука або стоїть, або дає конфлікт.
  describe("a hook that changed the member before the provision", () => {
    const START = 5
    const conflict = {
      error: Object.assign(new Error("command.conflict"), {
        code: "P0001",
        detail: "version",
      }),
    }
    const memberDatabase = (start: number | undefined) => {
      let version = start
      const sent: unknown[] = []
      const answer: Override = (text, params) => {
        if (text.includes("org_member_principal_provision")) {
          const before = version!
          version = before + 1
          return provisionAnswer({ ...memberRow, version }, before)
        }
        const save = text.includes("org_member_save")
        if (!save && !text.includes("org_member_delete")) return undefined
        const expected = params[1]
        sent.push(expected)
        if (expected !== (version === undefined ? null : String(version)))
          return conflict
        version = (version ?? 0) + 1
        return { rows: [{ r: JSON.stringify({ ...memberRow, version }) }] }
      }
      return { answer, sent, version: () => version }
    }
    const rename = (expectedVersion?: number) => ({
      action: "update" as const,
      object: ORG_MEMBER,
      id: MEMBER,
      values: { title: "Batch" },
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    })
    const createMember: Operation = {
      action: "create",
      object: ORG_MEMBER,
      id: MEMBER,
      values: { org: COMPANY, title: "Robot" },
    }
    const remove: Operation = {
      action: "delete",
      object: ORG_MEMBER,
      id: MEMBER,
      expectedVersion: START,
    }

    const PATHS: [string, number | undefined, Operation[], Operation][] = [
      ["an inherited version", undefined, [createMember], rename()],
      ["an own version", START, [], rename(START)],
      ["the version of a delete", START, [], remove],
    ]
    const runPath = async (
      start: number | undefined,
      before: Operation[],
      last: Operation,
      hook: boolean
    ) => {
      const member = memberDatabase(start)
      const { db, runtime } = await setupProvision(member.answer, {
        objectModules: hook
          ? {
              "Catalog.Client": {
                async onWrite({ ctx }) {
                  await ctx.run(rename(member.version()))
                },
              },
            }
          : {},
      })
      const work = runtime.run(session, [...before, create, onMember, last])
      return { db, member, work }
    }

    it.each(PATHS)("%s: command.conflict", async (_, start, before, last) => {
      const { db, work } = await runPath(start, before, last, true)
      expect(await failureOf(work)).toMatchObject({
        code: "command.conflict",
        fate: "not_applied",
      })
      expect(db.calls).not.toContainEqual(COMMIT)
    })

    it.each(PATHS)(
      "%s without the hook: the operation runs on the provisioned row",
      async (_, start, before, last) => {
        const { member, work } = await runPath(start, before, last, false)
        const result = await work
        const provisionedAt = (start ?? 1) + 1
        expect(member.sent.at(-1)).toBe(String(provisionedAt))
        expect(result.operations.at(-1)!.previousVersion).toBe(provisionedAt)
      }
    )
  })

  // Ядро іншої збірки: версії «до» немає, а вигадана сховала б чужу зміну.
  it("rolls back a core that answers a bare member row", async () => {
    const { db, runtime, log } = await setupProvision((text) =>
      text.includes("org_member_principal_provision")
        ? { rows: [{ r: JSON.stringify(memberRow) }] }
        : undefined
    )
    expect(await failureOf(runtime.run(session, onMember))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(db.calls).not.toContainEqual(COMMIT)
    expect(recordsOf(log).map(({ cause }) => cause?.message)).toContainEqual(
      expect.stringMatching(
        /^runtime\.save-shape-mismatch: .*org_member_principal_provision.*Catalog\.OrgMember/
      )
    )
  })

  it("ctx.run keeps a row type for every operation but provisionPrincipal and write", () => {
    const typed = (ctx: HookContext) => {
      expectTypeOf(ctx.run(create)).resolves.toEqualTypeOf<
        Record<string, unknown>
      >()
      expectTypeOf(ctx.run(onUsers)).resolves.toEqualTypeOf<Record<
        string,
        unknown
      > | null>()
      expectTypeOf(
        ctx.run({
          action: "write",
          object: { kind: "InformationRegister", name: "Rates" },
          mode: "keepExisting",
          filter: {},
          records: [{}],
        })
      ).resolves.toEqualTypeOf<null>()
    }
    expect(typed).toBeTypeOf("function")
  })

  it("on the membership catalog: the member row after filling and an update change, without hooks", async () => {
    const beforeWrite = vi.fn(({ draft }) => draft)
    const onWrite = vi.fn()
    const { db, runtime } = await setupProvision(undefined, {
      objectModules: { "Catalog.OrgMember": { beforeWrite, onWrite } },
    })
    const result = await runtime.run(session, [onMember])
    expect(result.operations.map(({ row }) => row)).toEqual([
      { ref: MEMBER, version: 2, org: COMPANY, user: USER, title: "Robot" },
    ])
    expect(result.changes).toEqual([
      {
        object: ORG_MEMBER,
        scopeKind: member.scopeKindId,
        scope: COMPANY,
        id: MEMBER,
        version: 2,
        operation: "update",
      },
    ])
    expect(db.calls).toEqual([
      ...OPEN,
      context("provisionPrincipal", "org_member", MEMBER),
      memberCall,
      EPOCH,
      COMMIT,
      { release: false },
    ])
    expect(beforeWrite).not.toHaveBeenCalled()
    expect(onWrite).not.toHaveBeenCalled()
  })

  it("the run completion counts an operation without a row, but not its row", async () => {
    const log = fullSink()
    const { runtime } = await setupProvision(undefined, { diagnostics: log })
    log.mockClear()
    await runtime.run(session, [create, onUsers])
    const [completion] = log.mock.calls
      .flatMap(([records]) => records.map(({ event }) => event))
      .filter(({ name }) => name === "runtime.call")
    expect(completion).toMatchObject({
      counts: { operations: 2, phases: 1, rows: 1 },
    })
  })

  it("on the Users catalog: a null row, no change, the new user as the root", async () => {
    const { db, runtime } = await setupProvision()
    const result = await runtime.run(session, [create, onUsers])
    expect(result.operations[1]!.row).toBeNull()
    expect(result.changes.map((c) => c.object)).toEqual([CLIENT])
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "client", ID),
      createCall,
      context("provisionPrincipal", "users", USER),
      usersCall,
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  it("ctx.run of a global provision gives the hook null", async () => {
    const seen: unknown[] = []
    const { runtime } = await setupProvision(undefined, {
      objectModules: {
        "Catalog.Client": {
          async beforeWrite({ ctx, draft }) {
            seen.push(await ctx.run(onUsers))
            return draft
          },
        },
      },
    })
    await runtime.run(session, create)
    expect(seen).toEqual([null])
  })

  it("a global core that returns a row is command.internal", async () => {
    const { runtime, log } = await setupProvision((text) =>
      text.includes("users_principal_provision")
        ? { rows: [{ r: JSON.stringify({ id: USER }) }] }
        : undefined
    )
    expect(await failureOf(runtime.run(session, onUsers))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(log).toHaveBeenCalled()
  })

  it("maps principal.not-pending of the core to its code on the member object", async () => {
    const { runtime } = await setupProvision((text) =>
      text.includes("org_member_principal_provision")
        ? {
            error: Object.assign(new Error("principal.not-pending"), {
              code: "P0001",
            }),
          }
        : undefined
    )
    expect(await failureOf(runtime.run(session, onMember))).toEqual({
      fate: "not_applied",
      code: "principal.not-pending",
      object: ORG_MEMBER,
      operation: "provisionPrincipal",
    })
  })
})

// І13: агентська сесія не провізує — відмова до бази, і для `ctx.run` —
// до ядра.
describe("a provision in a session with act", () => {
  it.each([
    ["on the membership catalog", onMember, ORG_MEMBER],
    ["on the Users catalog", onUsers, USERS],
  ])("%s is command.forbidden before the database", async (_, op, object) => {
    const { db, runtime } = await setupProvision()
    expect(await failureOf(runtime.run(agentSession, [create, op]))).toEqual({
      fate: "not_applied",
      code: "command.forbidden",
      object,
      operation: "provisionPrincipal",
    })
    expect(db.calls).toEqual([])
  })

  it("ctx.run is command.forbidden before the provision core", async () => {
    const { db, runtime } = await setupProvision(undefined, {
      objectModules: {
        "Catalog.Client": {
          async beforeWrite({ ctx, draft }) {
            await ctx.run(onMember)
            return draft
          },
        },
      },
    })
    expect(await failureOf(runtime.run(agentSession, create))).toEqual({
      fate: "not_applied",
      code: "command.forbidden",
      object: ORG_MEMBER,
      operation: "provisionPrincipal",
    })
    expect(
      db.calls.some(
        (c) => "text" in c && c.text.includes("principal_provision")
      )
    ).toBe(false)
  })
})

// Рівень — за фактом каталогу: `user` є рівно на довіднику членства.
describe("the provision input", () => {
  it.each<[string, Operation, string, typeof ORG_MEMBER]>([
    [
      "no user on the membership catalog",
      { ...onMember, user: undefined },
      "user",
      ORG_MEMBER,
    ],
    [
      "a user on the Users catalog",
      { ...onUsers, user: MEMBER },
      "user",
      USERS,
    ],
    [
      "a description over the Users length on the membership catalog",
      { ...onMember, description: "x".repeat(21) },
      "description",
      ORG_MEMBER,
    ],
    [
      "a description over the Users length on the Users catalog",
      { ...onUsers, description: "x".repeat(21) },
      "description",
      USERS,
    ],
  ])(
    "%s is command.invalid before the database",
    async (_, op, path, object) => {
      const { db, runtime } = await setupProvision()
      expect(await failureOf(runtime.run(session, [op]))).toEqual({
        fate: "not_applied",
        code: "command.invalid",
        path,
        pathKind: "structural",
        object,
      })
      expect(db.calls).toEqual([])
    }
  )

  it("takes a description of the Users length counted in characters", async () => {
    const { runtime } = await setupProvision()
    const result = await runtime.run(session, {
      ...onUsers,
      description: "ї".repeat(20),
    })
    expect(result.operations.map(({ row }) => row)).toEqual([null])
  })

  it("an object without the provision core is command.invalid: no principals", async () => {
    const { db, runtime } = await setup(undefined, { catalog: rootCatalog })
    expect(await failureOf(runtime.run(session, onMember))).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      path: "action",
      pathKind: "structural",
      object: ORG_MEMBER,
    })
    expect(db.calls).toEqual([])
  })
})

// Р-ПМ1-9: обробник конверта передає `null` як є — лише на позиції
// провізії глобального рівня; деінде `null` — дефект сервера.
describe("the null row through the data handler", () => {
  const request = (batch: unknown[]) => ({
    subject: session.sub,
    request: {
      type: "run",
      batch,
      kernels: {
        [member.id]: member.kernelHash,
        [users.id]: users.kernelHash,
      },
    },
  })
  const CONTEXT = { requestId: "provision-request-1" }
  const wireOnMember = { ...onMember, object: member.id }
  const wireOnUsers = { ...onUsers, object: users.id }

  it("sends null at the global position and the member row at the scope one", async () => {
    const { runtime } = await setupProvision()
    const log = handlerRecorder()
    const handle = createDataHandler(runtime, { diagnostics: log.diagnostics })
    const response = await handle(
      session,
      request([wireOnMember, wireOnUsers]),
      SAME_ORIGIN,
      CONTEXT
    )
    expect(log.causes()).toHaveLength(0)
    expect(response).toEqual({
      requestId: CONTEXT.requestId,
      ok: true,
      value: {
        operations: [
          {
            row: expect.objectContaining({ id: MEMBER, user_id: USER }),
            previousVersion: null,
            writtenVersion: null,
          },
          { row: null, previousVersion: null, writtenVersion: null },
        ],
        changes: [
          expect.objectContaining({ object: member.id, operation: "update" }),
        ],
        epoch: expect.any(String),
      },
      serverHash: expect.any(String),
    })
  })

  it.each<[string, unknown[], (Record<string, unknown> | null)[]]>([
    ["null at a membership provision", [wireOnMember], [null]],
    ["a row at a global provision", [wireOnUsers], [{ id: USER }]],
  ])("%s is command.internal", async (_, batch, rows) => {
    const { runtime } = await setupProvision()
    const log = handlerRecorder()
    const handle = createDataHandler(
      viewKeeping(runtime, {
        run: async (...args) => ({
          ...(await runtime.run(...args)),
          operations: rows.map((row) => ({
            row,
            previousVersion: null,
            writtenVersion: null,
          })),
        }),
      }),
      { diagnostics: log.diagnostics }
    )
    const response = await handle(session, request(batch), SAME_ORIGIN, CONTEXT)
    // Метод повернув значення: запис стоїть, тож доля — `applied`.
    expect(response).toEqual({
      requestId: CONTEXT.requestId,
      ok: false,
      error: { code: "command.internal", fate: "applied" },
      serverHash: expect.any(String),
    })
    expect(log.causes()).not.toHaveLength(0)
  })
})

// Р-ПМ1-10: запобіжник запису агента судить провізію явною гілкою — її
// контекст не `administerRights`; `describe` операції не показує.
describe("the agent and provisionPrincipal", () => {
  it("the provision cores carry no administerRights context", () => {
    expect(
      [member, users].flatMap((o) =>
        Object.values(o.operations ?? {}).map((t) => t.context)
      )
    ).not.toContain("administerRights")
  })

  it.each<[string, Operation, boolean, ReturnType<typeof agentWriteRefusal>]>([
    [
      "on the member catalog without rightsWrite",
      onMember,
      false,
      { object: ORG_MEMBER },
    ],
    [
      "on the Users catalog without rightsWrite",
      onUsers,
      false,
      { object: USERS },
    ],
    ["with rightsWrite", onUsers, true, undefined],
  ])("%s", (_, op, rightsWrite, expected) => {
    expect(
      agentWriteRefusal(provisionCatalog, [create, op], { rightsWrite })
    ).toEqual(expected)
  })

  it("describe shows neither the operation nor its verb", () => {
    expect(describeObject(provisionCatalog, users)).toMatchObject({
      operations: [],
      verbs: [],
    })
    expect(summarizeObject(member).operations).not.toContain(
      "provisionPrincipal"
    )
    expect(summarizeObject(users)).toMatchObject({ operations: [], verbs: [] })
  })
})
