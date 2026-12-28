import { runtimeCatalogSchema, type ObjectModule } from "simetra/model"
import { describe, expect, it } from "vitest"
import { failureOf } from "./fake-database"
import {
  COMPANY,
  ID,
  OTHER,
  catalog,
  client,
  organization,
  orgMember,
  rootCatalog,
} from "./fixtures"
import {
  CLIENT,
  OPEN,
  admitCreate,
  SAVE,
  TICKET,
  call,
  context,
  create,
  createOrganization,
  session,
  setup,
  setupRoots,
} from "./harness"

/**
 * Префікс номера в T3 (`docs/architecture/numbering.md` «Префікс»): приймання
 * ключа чернетки, перевірка довжини й усі налаштування контексту одним
 * оператором. Рівень unit: тут доводиться SQL-текст і порядок операторів; що
 * тригер читає налаштування — доводить DB-кейс.
 */

type Modules = Record<string, ObjectModule<object>>

// Реквізит-номер клієнта — `code` довжиною до 10 символів (фікстура).
const numbered = runtimeCatalogSchema.parse({
  ...catalog,
  objects: catalog.objects.map((o) =>
    o.name === client.name ? { ...o, numbering: { attribute: "code" } } : o
  ),
})
const withPrefix = (numberPrefix: unknown): Modules => ({
  "Catalog.Client": {
    beforeWrite: ({ draft }) => ({ ...draft, numberPrefix }) as typeof draft,
  },
})
const run = (objectModules: Modules, operation = create) =>
  setup(undefined, { catalog: numbered, objectModules }).then(
    async ({ db, runtime }) => ({
      db,
      runtime,
      attempt: () => runtime.run(session, operation),
    })
  )

describe("the number prefix in a phase", () => {
  it.each([
    ["a prefix", "AB-", "AB-"],
    ["no key", undefined, ""],
    ["an empty prefix", "", ""],
  ])(
    "sets it with the context in one statement: %s",
    async (_, key, expected) => {
      const { db, attempt } = await run(
        key === undefined ? {} : withPrefix(key)
      )
      await attempt()
      // Допуск перед хуком префікса не ставить: чернетки ще немає.
      const hooked = key !== undefined
      if (hooked) expect(db.calls[OPEN.length]).toEqual(admitCreate("client"))
      const at = OPEN.length + (hooked ? 1 : 0)
      const statement = db.calls[at]
      expect(statement).toEqual(context("create", "client", ID, expected))
      // Один оператор: префікс не залежить від того, чи дійшов черга до ядра.
      expect(db.calls[at + 1]).toEqual(
        call("client_save", SAVE, [
          JSON.stringify({ id: ID, code: "A", company_id: COMPANY }),
          null,
          null,
        ])
      )
      // Ключ `numberPrefix` не потрапляє в `p_item`.
      expect(JSON.stringify(db.calls[at + 1])).not.toContain("numberPrefix")
    }
  )

  it("does not leak into the next phase", async () => {
    const { db, attempt } = await run({
      "Catalog.Client": {
        beforeWrite: ({ draft }) => ({ ...draft, numberPrefix: "AB-" }),
        async onWrite({ ctx }) {
          await ctx.run({
            action: "create",
            object: TICKET,
            id: OTHER,
            values: { code: "R", company: COMPANY },
          })
        },
      },
    })
    await attempt()
    const prefixes = db.calls
      .filter((c) => "text" in c && c.text.includes("simetra.number_prefix"))
      .map((c) => ("params" in c ? c.params?.[1] : undefined))
    // Вкладена фаза без префікса ставить порожній, а не лишає префікс клієнта.
    expect(prefixes).toEqual(["AB-", ""])
  })

  it("accepts an update of an object with numbering", async () => {
    const { db, attempt } = await run(withPrefix("AB-"), {
      action: "update",
      object: CLIENT,
      id: ID,
      expectedVersion: 1,
      values: { code: "A" },
    } as never)
    await attempt()
    expect(db.calls).toContainEqual(context("update", "client", ID, "AB-"))
  })

  it.each([
    ["an object without numbering", "AB-", "Catalog.Ticket", "numberPrefix"],
    ["a non-string value", 5, "Catalog.Client", "numberPrefix"],
  ])("refuses a prefix on %s as a structural key", async (_, v, key, path) => {
    const target = key === "Catalog.Ticket" ? TICKET : CLIENT
    const { runtime } = await setup(undefined, {
      catalog: numbered,
      objectModules: {
        [key]: { beforeWrite: ({ draft }) => ({ ...draft, numberPrefix: v }) },
      } as Modules,
    })
    const error = await failureOf(
      runtime.run(session, {
        action: "create",
        object: target,
        id: ID,
        values: { code: "A", company: COMPANY },
      })
    )
    expect(error).toMatchObject({
      code: "command.invalid",
      path,
      pathKind: "structural",
    })
  })

  it.each(["AB1", "ABCDEFGHIJ", "ABCDEFGHI-"])(
    "refuses the prefix %s with number-prefix before the database",
    async (prefix) => {
      const { db, attempt } = await run(withPrefix(prefix))
      expect(await failureOf(attempt())).toMatchObject({
        code: "command.invalid",
        reason: "number-prefix",
      })
      expect(
        db.calls.some((c) => "text" in c && c.text.includes("client_save"))
      ).toBe(false)
    }
  )

  it("accepts a prefix one character shorter than the number", async () => {
    // Код — до 10 символів: дев'ять лишає місце для однієї цифри.
    const { attempt } = await run(withPrefix("ABCDEFGHI"))
    await expect(attempt()).resolves.toBeDefined()
  })
})

describe("the number prefix in the root phase", () => {
  // Корінь і його учасник-творець — обидва з нумерацією.
  const numberedRoots = runtimeCatalogSchema.parse({
    ...rootCatalog,
    objects: rootCatalog.objects.map((o) =>
      o.id === organization.id
        ? { ...o, numbering: { attribute: "code" } }
        : o.id === orgMember.id
          ? { ...o, numbering: { attribute: "title" } }
          : o
    ),
  })

  it("passes the root prefix to the root core, in its one context statement", async () => {
    const { db, runtime } = await setupRoots(undefined, {
      catalog: numberedRoots,
      objectModules: {
        "Catalog.Organization": {
          beforeWrite: ({ draft }) => ({ ...draft, numberPrefix: "AB-" }),
        },
      },
    })
    await runtime.run(session, createOrganization)
    const at = db.calls.findIndex(
      (c) => "text" in c && c.text.includes("_create_root")
    )
    expect(db.calls[at - 1]).toMatchObject({
      params: [expect.stringContaining('"organization"'), "AB-", ""],
    })
  })

  // Невалідний префікс не має давати іншої відмови, ніж валідний: ключ
  // чернетки членства — структурний дефект `creatorMember` за будь-якого значення.
  it.each(["AB-", "AB1"])(
    "refuses numberPrefix %j in the draft of the creator member",
    async (numberPrefix) => {
      const { runtime } = await setupRoots(undefined, {
        catalog: numberedRoots,
        objectModules: {
          "Catalog.OrgMember": {
            beforeWrite: ({ draft }) => ({ ...draft, numberPrefix }),
          },
        },
      })
      expect(
        await failureOf(runtime.run(session, createOrganization))
      ).toMatchObject({
        code: "command.invalid",
        path: "creatorMember",
        pathKind: "structural",
      })
    }
  )
})
