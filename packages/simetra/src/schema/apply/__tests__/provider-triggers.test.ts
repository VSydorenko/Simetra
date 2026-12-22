import { describe, expect, it } from "vitest"
import { compile, loadSqlParser, type CompiledModel } from "simetra/compiler"
import { quoteIdent, type CatalogModel } from "simetra/model"
import {
  appliedCatalog,
  providerTriggerConflicts,
  providerTriggerKey,
} from "simetra/schema"
import {
  catalog,
  metaFiles,
  project,
  uuid,
} from "../../../compiler/__tests__/helpers"

/**
 * Перевірки плану перед кроками (спека промоції §9.2): чужий тригер
 * з ім'ям згенерованого на таблиці провайдера.
 */

const HANDLER = `CREATE FUNCTION public.on_user() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  RETURN NEW;
END $$;`

const ITEM_HANDLER = `CREATE FUNCTION public.on_item() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
BEGIN
  RETURN NEW;
END $$;`

async function compiled(
  entries: Record<string, unknown>
): Promise<CompiledModel> {
  const result = await compile(
    metaFiles({ "project.meta.json": project(), ...entries })
  )
  expect(result.diagnostics).toEqual([])
  return result.model!
}

const subscription = (n: number, name: string, data: object) => ({
  [`event-subscriptions/${name}/${name}.meta.json`]: {
    id: uuid(n),
    kind: "EventSubscription",
    name,
    ...data,
  },
})

/** Підписка `on_user` на `better_auth."user"` і підписка `on_item` на довідник. */
const withSubscriptions = () =>
  compiled({
    "catalogs/Item/Item.meta.json": catalog("Item"),
    ...subscription(7301, "OnUser", {
      physicalName: "on_user",
      sources: [{ providerTable: "better_auth.user" }],
      event: "onWrite",
      handler: { schema: "public", name: "on_user" },
    }),
    ...subscription(7302, "OnItem", {
      physicalName: "on_item",
      sources: [{ kind: "Catalog", name: "Item" }],
      event: "onWrite",
      handler: { schema: "public", name: "on_item" },
    }),
    "sql/public/handlers.sql": `${HANDLER}\n${ITEM_HANDLER}`,
  })

const trigger = (schema: string, table: string, name: string, sql: string) => ({
  class: "trigger" as const,
  identity: `trigger:${schema}.${quoteIdent(table)}.${name}`,
  schema,
  name,
  sql,
})

const catalogOf = (units: CatalogModel["units"]): CatalogModel => ({
  tables: [],
  enumTypes: [],
  units,
})

const parser = await loadSqlParser()

/** Застосований каталог marker з цими одиницями — так, як його читає план. */
const appliedOf = (units: CatalogModel["units"]) =>
  appliedCatalog(catalogOf(units), parser)

/** Чужий тригер з ім'ям згенерованого: інша функція. */
const FOREIGN_ON_USER = trigger(
  "better_auth",
  "user",
  "on_user",
  'CREATE TRIGGER on_user AFTER INSERT ON better_auth."user" FOR EACH ROW EXECUTE FUNCTION public.foreign_fn()'
)

describe("providerTriggerConflicts", () => {
  it("refuses a foreign trigger that holds the generated name on a provider table", async () => {
    const model = await withSubscriptions()
    const found = providerTriggerConflicts({
      desired: model.sqlUnits,
      live: catalogOf([FOREIGN_ON_USER]),
      applied: undefined,
      appSchemas: ["public", "simetra"],
      present: new Set(),
      parse: await loadSqlParser(),
    })
    expect(found).toEqual([
      expect.objectContaining({
        code: "plan.provider-trigger-taken",
        severity: "error",
        params: { trigger: "on_user", table: "better_auth.user" },
      }),
    ])
  })

  it("lets an applied trigger change as usual", async () => {
    const model = await withSubscriptions()
    const found = providerTriggerConflicts({
      desired: model.sqlUnits,
      live: catalogOf([FOREIGN_ON_USER]),
      applied: appliedOf([FOREIGN_ON_USER]),
      appSchemas: ["public", "simetra"],
      present: new Set(),
      parse: await loadSqlParser(),
    })
    expect(found).toEqual([])
  })

  it("compares parse trees, not the pg_get_triggerdef text", async () => {
    // Живий текст — `pg_get_triggerdef`: без лапок і `;`, той самий тригер
    const model = await withSubscriptions()
    const found = providerTriggerConflicts({
      desired: model.sqlUnits,
      live: catalogOf([
        trigger(
          "better_auth",
          "user",
          "on_user",
          'CREATE TRIGGER on_user AFTER INSERT OR UPDATE ON better_auth."user" FOR EACH ROW EXECUTE FUNCTION public.on_user()'
        ),
      ]),
      applied: undefined,
      appSchemas: ["public", "simetra"],
      present: new Set(),
      parse: await loadSqlParser(),
    })
    expect(found).toEqual([])
  })

  it("leaves triggers on tables of the managed schemas alone", async () => {
    const model = await withSubscriptions()
    const found = providerTriggerConflicts({
      desired: model.sqlUnits,
      live: catalogOf([
        trigger(
          "public",
          "item",
          "on_item",
          "CREATE TRIGGER on_item AFTER DELETE ON public.item FOR EACH ROW EXECUTE FUNCTION public.foreign_fn()"
        ),
      ]),
      applied: undefined,
      appSchemas: ["public", "simetra"],
      present: new Set(),
      parse: await loadSqlParser(),
    })
    expect(found).toEqual([])
  })

  it("takes a function name without a schema for another function", async () => {
    // Витяг двигуна ставить `search_path` у `pg_catalog`, тож живий текст
    // завжди кваліфікує функцію схемою; ім'я без схеми — інше дерево, і
    // тотожний тригер хибної відмови не дає лише завдяки цій кваліфікації
    const model = await withSubscriptions()
    const found = providerTriggerConflicts({
      desired: model.sqlUnits,
      live: catalogOf([
        trigger(
          "better_auth",
          "user",
          "on_user",
          'CREATE TRIGGER on_user AFTER INSERT OR UPDATE ON better_auth."user" FOR EACH ROW EXECUTE FUNCTION on_user()'
        ),
      ]),
      applied: undefined,
      appSchemas: ["public", "simetra"],
      present: new Set(),
      parse: await loadSqlParser(),
    })
    expect(found.map((d) => d.code)).toEqual(["plan.provider-trigger-taken"])
  })

  describe("whenChanged on a varchar column of the provider table", () => {
    // `pg_get_triggerdef` друкує умову над `varchar` з `::text`, генератор —
    // без нього: тотожний тригер не мусить ставати «чужим»
    const withColumns = (whenChanged: string[]) =>
      compiled({
        ...subscription(7303, "OnUser", {
          physicalName: "on_user",
          sources: [{ providerTable: "better_auth.user" }],
          event: "onWrite",
          whenChanged,
          handler: { schema: "public", name: "on_user" },
        }),
        "sql/public/handlers.sql": HANDLER,
      })
    const conflicts = async (when: string, whenChanged = ["email"]) =>
      providerTriggerConflicts({
        desired: (await withColumns(whenChanged)).sqlUnits,
        live: catalogOf([
          trigger(
            "better_auth",
            "user",
            "on_user",
            `CREATE TRIGGER on_user AFTER UPDATE ON better_auth."user" FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION public.on_user()`
          ),
        ]),
        applied: undefined,
        appSchemas: ["public", "simetra"],
        present: new Set(),
        parse: await loadSqlParser(),
      }).map((d) => d.code)

    it("takes the live ::text form for the same trigger", async () => {
      expect(
        await conflicts(
          "((old.email)::text IS DISTINCT FROM (new.email)::text)"
        )
      ).toEqual([])
    })

    it("still refuses a trigger that differs in something else", async () => {
      expect(
        await conflicts("((old.name)::text IS DISTINCT FROM (new.name)::text)")
      ).toEqual(["plan.provider-trigger-taken"])
      expect(
        await conflicts(
          "((old.email)::integer IS DISTINCT FROM (new.email)::integer)"
        )
      ).toEqual(["plan.provider-trigger-taken"])
    })

    it("takes the live ::text form of several columns joined by OR", async () => {
      expect(
        await conflicts(
          "(((old.email)::text IS DISTINCT FROM (new.email)::text) OR ((old.name)::text IS DISTINCT FROM (new.name)::text))",
          ["email", "name"]
        )
      ).toEqual([])
    })

    it("still refuses when one disjunct names another column", async () => {
      expect(
        await conflicts(
          "(((old.email)::text IS DISTINCT FROM (new.email)::text) OR ((old.role)::text IS DISTINCT FROM (new.role)::text))",
          ["email", "name"]
        )
      ).toEqual(["plan.provider-trigger-taken"])
    })
  })

  describe("a name taken outside the boundary", () => {
    // Свідок не бачить тригера, функція якого у схемі провайдера: базова
    // політика його виключає, а засів тіні переносить. Зайнятість імені — з
    // каталогу цілі
    const conflicts = async (
      present: string[],
      applied?: ReturnType<typeof appliedOf>
    ) =>
      providerTriggerConflicts({
        desired: (await withSubscriptions()).sqlUnits,
        live: catalogOf([]),
        applied,
        appSchemas: ["public", "simetra"],
        present: new Set(present),
        parse: await loadSqlParser(),
      })

    it("refuses a generated name the catalog holds on the same table", async () => {
      expect(
        await conflicts([
          providerTriggerKey(
            { schema: "better_auth", name: "user" },
            "on_user"
          ),
        ])
      ).toEqual([
        expect.objectContaining({
          code: "plan.provider-trigger-taken",
          params: { trigger: "on_user", table: "better_auth.user" },
        }),
      ])
    })

    it("lets the name pass on another table", async () => {
      expect(
        await conflicts([
          providerTriggerKey(
            { schema: "better_auth", name: "account" },
            "on_user"
          ),
        ])
      ).toEqual([])
    })
  })

  describe("the applied catalog of a marker (platform spec §6.2)", () => {
    // Таблиця провайдера `better_auth."user"`: ключове слово — у лапках за
    // правилом ідентичності, а marker, записаний до нього, тримає
    // `trigger:better_auth.user.on_user`
    const onUser = () =>
      compiled({
        "project.meta.json": project({ database: { provider: "postgres" } }),
        ...subscription(7304, "OnUser", {
          physicalName: "on_user",
          sources: [{ providerTable: "better_auth.user" }],
          event: "onWrite",
          handler: { schema: "public", name: "on_user" },
        }),
        "sql/public/handlers.sql": HANDLER,
      })
    /** Наш тригер у попередньому визначенні: його змінює звичайний крок. */
    const EARLIER =
      'CREATE TRIGGER on_user AFTER INSERT ON better_auth."user" FOR EACH ROW EXECUTE FUNCTION public.on_user()'
    const STORED = {
      ...trigger("better_auth", "user", "on_user", EARLIER),
      identity: "trigger:better_auth.user.on_user",
    }
    const LIVE = {
      ...trigger("better_auth", "user", "on_user", EARLIER),
      identity: 'trigger:better_auth."user".on_user',
    }
    const conflicts = async (
      live: CatalogModel["units"],
      applied: CatalogModel["units"]
    ) =>
      providerTriggerConflicts({
        desired: (await onUser()).sqlUnits,
        live: catalogOf(live),
        applied: appliedOf(applied),
        appSchemas: ["public", "simetra"],
        present: new Set(),
        parse: parser,
      })

    it("sees its own trigger recorded in the older identity form", async () => {
      expect(await conflicts([LIVE], [STORED])).toEqual([])
    })

    it("lets a trigger the target does not have pass with an unreadable unit", async () => {
      // Ні живого тригера, ні імені в каталогі: займати нічого, тож нечитна
      // одиниця marker відмови не дає
      expect(
        await conflicts([], [trigger("app", "t", "x", "CREATE TRIGGER x ???")])
      ).toEqual([])
    })

    it("refuses the identical live trigger when a marker unit does not read", async () => {
      // Без нечитної одиниці тотожний тригер пропускається; з нею тотожність
      // не доводить, що тригер наш
      const desired = (await onUser()).sqlUnits.find(
        (u) => u.class === "trigger" && u.name === "on_user"
      )!
      const same = { ...LIVE, sql: desired.sql }
      expect(await conflicts([same], [])).toEqual([])
      expect(
        await conflicts(
          [same],
          [trigger("app", "t", "x", "CREATE TRIGGER x ???")]
        )
      ).toEqual([
        expect.objectContaining({
          code: "plan.provider-trigger-taken",
          params: { trigger: "on_user", table: "better_auth.user" },
        }),
      ])
    })
  })

  it("refuses when the live trigger text does not parse", async () => {
    // Не розібраний текст не доводить тотожності: обережно — відмова
    const model = await withSubscriptions()
    const found = providerTriggerConflicts({
      desired: model.sqlUnits,
      live: catalogOf([
        trigger("better_auth", "user", "on_user", "CREATE TRIGGER on_user ???"),
      ]),
      applied: undefined,
      appSchemas: ["public", "simetra"],
      present: new Set(),
      parse: await loadSqlParser(),
    })
    expect(found).toEqual([
      expect.objectContaining({
        code: "plan.provider-trigger-taken",
        params: { trigger: "on_user", table: "better_auth.user" },
      }),
    ])
  })
})
