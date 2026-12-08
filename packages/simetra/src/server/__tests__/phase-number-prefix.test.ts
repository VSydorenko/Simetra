import { runtimeCatalogSchema, type ObjectModule } from "simetra/model"
import { describe, expect, it } from "vitest"
import { failureOf } from "./fake-database"
import { COMPANY, ID, OTHER, catalog, client } from "./fixtures"
import {
  CLIENT,
  OPEN,
  SAVE,
  TICKET,
  call,
  context,
  create,
  session,
  setup,
} from "./harness"

/**
 * Префікс номера в T3 (Р-К2-8, І8): приймання ключа чернетки, перевірка
 * довжини й обидва налаштування контексту одним оператором. Рівень unit: тут
 * доводиться SQL-текст і порядок операторів; що тригер читає налаштування —
 * доводить DB-кейс задачі 8.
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
  ])("sets both settings in one statement: %s", async (_, key, expected) => {
    const { db, attempt } = await run(key === undefined ? {} : withPrefix(key))
    await attempt()
    const statement = db.calls[OPEN.length]
    expect(statement).toEqual(context("create", "client", ID, expected))
    // Один оператор: префікс не залежить від того, чи дійшов черга до ядра.
    expect(db.calls[OPEN.length + 1]).toEqual(
      call("client_save", SAVE, [
        JSON.stringify({ id: ID, code: "A", company_id: COMPANY }),
        null,
        null,
      ])
    )
    // Ключ `numberPrefix` не потрапляє в `p_item`.
    expect(JSON.stringify(db.calls[OPEN.length + 1])).not.toContain(
      "numberPrefix"
    )
  })

  it("does not leak into the next phase", async () => {
    const { db, attempt } = await run({
      "Catalog.Client": {
        async beforeWrite({ ctx, draft }) {
          await ctx.run({
            action: "create",
            object: TICKET,
            id: OTHER,
            values: { code: "R" },
          })
          return { ...draft, numberPrefix: "AB-" }
        },
      },
    })
    await attempt()
    const prefixes = db.calls
      .filter((c) => "text" in c && c.text.includes("simetra.number_prefix"))
      .map((c) => ("params" in c ? c.params?.[1] : undefined))
    // Вкладена фаза без префікса йде першою й ставить порожній, потім —
    // фаза клієнта зі своїм.
    expect(prefixes).toEqual(["", "AB-"])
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
        values: {
          code: "A",
          ...(target === CLIENT ? { company: COMPANY } : {}),
        },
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
