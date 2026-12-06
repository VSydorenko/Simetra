import { describe, expect, it } from "vitest"
import { compile, type SqlUnit } from "simetra/compiler"
import type { PhysicalTable } from "simetra/model"
import { renderDesiredState } from "simetra/schema"
import {
  acceptDebt,
  attribute,
  catalog,
  metaFiles,
  project,
  salesDocument,
} from "../../compiler/__tests__/helpers"

const MISC = "sql/app/misc.sql"

function domain(extraSql = ""): Record<string, unknown> {
  return {
    "project.meta.json": project({ defaultSchema: "app" }),
    "catalogs/Item/Item.meta.json": catalog("Item", {
      attributes: [
        attribute("category", {
          physicalName: "category_id",
          type: "Ref",
          ref: { kind: "Catalog", name: "Category" },
        }),
      ],
    }),
    "catalogs/Category/Category.meta.json": catalog("Category", {
      attributes: [
        attribute("parentItem", {
          physicalName: "parent_item_id",
          type: "Ref",
          ref: { kind: "Catalog", name: "Item" },
        }),
      ],
    }),
    [MISC]: extraSql,
  }
}

/** Предмет — порядок рендера одиниць, а не ратчет: увесь борг фікстури прийнято. */
async function render(entries: Record<string, unknown>) {
  const result = await compile(await acceptDebt(metaFiles(entries)))
  expect(result.diagnostics).toEqual([])
  return renderDesiredState(result.model!)
}

const labels = (state: { statements: { kind: string; object: string }[] }) =>
  state.statements.map((s) => `${s.kind} ${s.object}`)

describe("renderDesiredState", () => {
  it("schemas first, then creation order, then foreign keys", async () => {
    const state = await render(domain())
    const kinds = state.statements.map((s) => s.kind)
    expect(kinds[0]).toBe("schema")
    const firstFk = kinds.indexOf("foreignKey")
    expect(firstFk).toBeGreaterThan(kinds.lastIndexOf("table"))
    expect(kinds.slice(firstFk).every((k) => k === "foreignKey")).toBe(true)
    expect(labels(state)).toMatchInlineSnapshot(`
      [
        "schema app",
        "schema simetra",
        "table app.category",
        "index app.category_description_id_idx",
        "index app.category_description_search_idx",
        "index app.category_parent_item_id_idx",
        "index app.category_predefined_name_idx",
        "rowLevelSecurity app.category",
        "table app.item",
        "index app.item_category_id_idx",
        "index app.item_description_id_idx",
        "index app.item_description_search_idx",
        "index app.item_predefined_name_idx",
        "rowLevelSecurity app.item",
        "table simetra.number_counters",
        "table simetra.numbers",
        "index simetra.numbers_unique",
        "rowLevelSecurity simetra.numbers",
        "table simetra.signal_outbox",
        "rowLevelSecurity simetra.signal_outbox",
        "unit grant:grant:schema:app:authenticated:usage",
        "unit grant:grant:schema:app:simetra_command:usage",
        "unit grant:grant:schema:simetra:simetra_signal_consumer:usage",
        "unit grant:revoke:sequence:simetra.signal_outbox_id_seq:anon:all",
        "unit grant:revoke:sequence:simetra.signal_outbox_id_seq:authenticated:all",
        "unit grant:revoke:sequence:simetra.signal_outbox_id_seq:public:all",
        "unit grant:revoke:sequence:simetra.signal_outbox_id_seq:service_role:all",
        "unit grant:revoke:table:app.category:anon:all",
        "unit grant:revoke:table:app.category:authenticated:all",
        "unit grant:revoke:table:app.category:public:all",
        "unit grant:revoke:table:app.category:service_role:all",
        "unit grant:grant:table:app.category:authenticated:select",
        "unit grant:grant:table:app.category:simetra_command:insert(code,description,id,parent_item_id)",
        "unit grant:grant:table:app.category:simetra_command:select",
        "unit grant:grant:table:app.category:simetra_command:update(code,deletion_mark,description,parent_item_id)",
        "unit grant:revoke:table:app.item:anon:all",
        "unit grant:revoke:table:app.item:authenticated:all",
        "unit grant:revoke:table:app.item:public:all",
        "unit grant:revoke:table:app.item:service_role:all",
        "unit grant:grant:table:app.item:authenticated:select",
        "unit grant:grant:table:app.item:simetra_command:insert(category_id,code,description,id)",
        "unit grant:grant:table:app.item:simetra_command:select",
        "unit grant:grant:table:app.item:simetra_command:update(category_id,code,deletion_mark,description)",
        "unit grant:revoke:table:simetra.signal_outbox:anon:all",
        "unit grant:revoke:table:simetra.signal_outbox:authenticated:all",
        "unit grant:revoke:table:simetra.signal_outbox:public:all",
        "unit grant:revoke:table:simetra.signal_outbox:service_role:all",
        "unit grant:grant:table:simetra.signal_outbox:simetra_command:insert(method,payload)",
        "unit grant:grant:table:simetra.signal_outbox:simetra_signal_consumer:delete",
        "unit grant:grant:table:simetra.signal_outbox:simetra_signal_consumer:select",
        "unit function:simetra.key_immutable()",
        "unit grant:revoke:function:simetra.key_immutable():anon:execute",
        "unit grant:revoke:function:simetra.key_immutable():authenticated:execute",
        "unit grant:revoke:function:simetra.key_immutable():public:execute",
        "unit grant:revoke:function:simetra.key_immutable():service_role:execute",
        "unit trigger:app.category.category_simetra_key",
        "unit trigger:app.category.category_simetra_key_after",
        "unit trigger:app.item.item_simetra_key",
        "unit trigger:app.item.item_simetra_key_after",
        "unit function:simetra.number_assign()",
        "unit grant:revoke:function:simetra.number_assign():anon:execute",
        "unit grant:revoke:function:simetra.number_assign():authenticated:execute",
        "unit grant:revoke:function:simetra.number_assign():public:execute",
        "unit grant:revoke:function:simetra.number_assign():service_role:execute",
        "unit trigger:app.category.category_simetra_number",
        "unit trigger:app.item.item_simetra_number",
        "unit function:simetra.number_counter_reseed(uuid,uuid)",
        "unit grant:revoke:function:simetra.number_counter_reseed(uuid,uuid):anon:execute",
        "unit grant:revoke:function:simetra.number_counter_reseed(uuid,uuid):authenticated:execute",
        "unit grant:revoke:function:simetra.number_counter_reseed(uuid,uuid):public:execute",
        "unit grant:revoke:function:simetra.number_counter_reseed(uuid,uuid):service_role:execute",
        "unit function:simetra.number_registry()",
        "unit grant:revoke:function:simetra.number_registry():anon:execute",
        "unit grant:revoke:function:simetra.number_registry():authenticated:execute",
        "unit grant:revoke:function:simetra.number_registry():public:execute",
        "unit grant:revoke:function:simetra.number_registry():service_role:execute",
        "unit trigger:app.category.category_simetra_number_registry",
        "unit trigger:app.category.category_simetra_number_registry_truncate",
        "unit trigger:app.category.category_simetra_number_registry_update",
        "unit trigger:app.item.item_simetra_number_registry",
        "unit trigger:app.item.item_simetra_number_registry_truncate",
        "unit trigger:app.item.item_simetra_number_registry_update",
        "unit function:simetra.numbers_rebuild(uuid)",
        "unit grant:revoke:function:simetra.numbers_rebuild(uuid):anon:execute",
        "unit grant:revoke:function:simetra.numbers_rebuild(uuid):authenticated:execute",
        "unit grant:revoke:function:simetra.numbers_rebuild(uuid):public:execute",
        "unit grant:revoke:function:simetra.numbers_rebuild(uuid):service_role:execute",
        "unit function:simetra.numbers_verify(uuid)",
        "unit grant:revoke:function:simetra.numbers_verify(uuid):anon:execute",
        "unit grant:revoke:function:simetra.numbers_verify(uuid):authenticated:execute",
        "unit grant:revoke:function:simetra.numbers_verify(uuid):public:execute",
        "unit grant:revoke:function:simetra.numbers_verify(uuid):service_role:execute",
        "unit function:simetra.rich_text_is_empty(jsonb)",
        "unit grant:revoke:function:simetra.rich_text_is_empty(jsonb):public:execute",
        "unit grant:grant:function:simetra.rich_text_is_empty(jsonb):anon:execute",
        "unit grant:grant:function:simetra.rich_text_is_empty(jsonb):authenticated:execute",
        "unit grant:grant:function:simetra.rich_text_is_empty(jsonb):service_role:execute",
        "unit grant:grant:function:simetra.rich_text_is_empty(jsonb):simetra_command:execute",
        "unit function:simetra.signal_outbox_notify()",
        "unit grant:revoke:function:simetra.signal_outbox_notify():anon:execute",
        "unit grant:revoke:function:simetra.signal_outbox_notify():authenticated:execute",
        "unit grant:revoke:function:simetra.signal_outbox_notify():public:execute",
        "unit grant:revoke:function:simetra.signal_outbox_notify():service_role:execute",
        "unit function:simetra.signal_outbox_prune("interval")",
        "unit grant:revoke:function:simetra.signal_outbox_prune("interval"):anon:execute",
        "unit grant:revoke:function:simetra.signal_outbox_prune("interval"):authenticated:execute",
        "unit grant:revoke:function:simetra.signal_outbox_prune("interval"):public:execute",
        "unit grant:revoke:function:simetra.signal_outbox_prune("interval"):service_role:execute",
        "unit function:simetra.signal_outbox_stamp()",
        "unit grant:revoke:function:simetra.signal_outbox_stamp():anon:execute",
        "unit grant:revoke:function:simetra.signal_outbox_stamp():authenticated:execute",
        "unit grant:revoke:function:simetra.signal_outbox_stamp():public:execute",
        "unit grant:revoke:function:simetra.signal_outbox_stamp():service_role:execute",
        "unit function:simetra.touch()",
        "unit grant:revoke:function:simetra.touch():anon:execute",
        "unit grant:revoke:function:simetra.touch():authenticated:execute",
        "unit grant:revoke:function:simetra.touch():public:execute",
        "unit grant:revoke:function:simetra.touch():service_role:execute",
        "unit trigger:app.category.category_simetra_touch",
        "unit trigger:app.item.item_simetra_touch",
        "unit policy:simetra.signal_outbox.signal_outbox_consumer_delete",
        "unit policy:simetra.signal_outbox.signal_outbox_consumer_select",
        "unit sequence:simetra.row_version",
        "unit grant:revoke:sequence:simetra.row_version:anon:all",
        "unit grant:revoke:sequence:simetra.row_version:authenticated:all",
        "unit grant:revoke:sequence:simetra.row_version:public:all",
        "unit grant:revoke:sequence:simetra.row_version:service_role:all",
        "unit trigger:simetra.signal_outbox.simetra_signal_outbox_notify",
        "unit trigger:simetra.signal_outbox.simetra_signal_outbox_stamp",
        "foreignKey app.category",
        "foreignKey app.item",
      ]
    `)
    expect(state.sql).toBe(state.statements.map((s) => s.sql).join("\n\n"))
  })

  it("extension unit before tables", async () => {
    const state = await render(
      domain('CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;')
    )
    const list = labels(state)
    // Схема `extensions` належить провайдеру: `CREATE SCHEMA` для неї не
    // емітується, а розширення стоїть перед таблицями. `simetra` — схема
    // функції механіки рядка.
    expect(list.filter((l) => l.startsWith("schema "))).toEqual([
      "schema app",
      "schema simetra",
    ])
    expect(list.indexOf('unit extension:"uuid-ossp"')).toBeGreaterThan(-1)
    expect(list.indexOf('unit extension:"uuid-ossp"')).toBeLessThan(
      list.findIndex((l) => l.startsWith("table "))
    )
    expect(state.sql).not.toContain("CREATE SCHEMA IF NOT EXISTS extensions")
    expect(state.sql).toContain(
      'CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;'
    )
  })

  it("provider schemas are not created", () => {
    const table = (schema: string, name: string): PhysicalTable => ({
      schema,
      name,
      origin: { objectId: "x" },
      rowLevelSecurity: "off",
      columns: [{ name: "id", type: "uuid", notNull: true, origin: {} }],
      uniques: [],
      checks: [],
      foreignKeys: [],
      indexes: [],
    })
    const names = [
      "public",
      "auth",
      "storage",
      "realtime",
      "extensions",
      "b",
      "a",
    ]
    const state = renderDesiredState({
      physical: { tables: names.map((s) => table(s, "t")), enumTypes: [] },
      sqlUnits: [],
      creationOrder: names.map((s) => ({
        type: "table",
        schema: s,
        name: "t",
      })),
    })
    expect(
      state.statements.filter((s) => s.kind === "schema").map((s) => s.sql)
    ).toEqual([
      "CREATE SCHEMA IF NOT EXISTS a;",
      "CREATE SCHEMA IF NOT EXISTS b;",
    ])
  })

  it("movement wrapper after its tables", async () => {
    const result = await compile(
      metaFiles({ "project.meta.json": project(), ...salesDocument() })
    )
    expect(result.diagnostics).toEqual([])
    const model = result.model!
    const wrapper = model.sqlUnits.find((u) => u.class === "movementQuery")!
    expect(wrapper).toBeDefined()
    const state = renderDesiredState(model)
    const wrapperIndex = state.statements.findIndex(
      (s) => s.kind === "unit" && s.object === wrapper.identity
    )
    const tableIndexes = state.statements
      .map((s, i) => (s.kind === "table" ? i : -1))
      .filter((i) => i >= 0)
    expect(wrapperIndex).toBeGreaterThan(-1)
    // Обгортка читає таблиці регістра й документа: усі вони вже створені.
    for (const name of ["sale", "stock"]) {
      const at = state.statements.findIndex(
        (s) => s.kind === "table" && s.object.endsWith(`.${name}`)
      )
      expect(at).toBeGreaterThan(-1)
      expect(at).toBeLessThan(wrapperIndex)
    }
    expect(tableIndexes.length).toBeGreaterThan(1)
  })

  it("the platform layer: schema first, the identities foreign key among the last", async () => {
    const result = await compile(
      metaFiles({
        "project.meta.json": project({ defaultSchema: "app" }),
        "catalogs/Users/Users.meta.json": catalog("Users", {
          role: "users",
          scope: "none",
        }),
      })
    )
    expect(result.diagnostics).toEqual([])
    const state = renderDesiredState(result.model!)
    const all = labels(state)
    // Схему `simetra` створює той самий шар — першим оператором, до будь-якого
    // її об'єкта.
    const schema = all.indexOf("schema simetra")
    expect(schema).toBeGreaterThan(-1)
    expect(
      state.statements.findIndex(
        (s) => s.kind !== "schema" && s.sql.includes("simetra")
      )
    ).toBeGreaterThan(schema)
    const kinds = state.statements.map((s) => s.kind)
    const identitiesFk = all.indexOf("foreignKey simetra.identities")
    expect(identitiesFk).toBeGreaterThan(kinds.lastIndexOf("unit"))
    expect(identitiesFk).toBeGreaterThan(kinds.lastIndexOf("table"))
    expect(state.statements[identitiesFk]!.sql.replace(/\s+/g, " ")).toContain(
      "DEFERRABLE INITIALLY DEFERRED"
    )
  })

  it("a unit ending with a line comment still terminates", () => {
    const unit = (name: string, sql: string) =>
      ({
        class: "function",
        identity: `function:app.${name}()`,
        schema: "app",
        name,
        module: "m",
        sql,
      }) as SqlUnit
    const units = [
      unit("a", "select 1 -- note"),
      unit("b", "select 2 -- done;"),
      unit("c", "select 3"),
      unit("d", "select 4;"),
    ]
    const state = renderDesiredState({
      physical: { tables: [], enumTypes: [] },
      sqlUnits: units,
      creationOrder: units.map((u) => ({ type: "unit", identity: u.identity })),
    })
    expect(state.sql).toMatchInlineSnapshot(`
      "CREATE SCHEMA IF NOT EXISTS app;

      select 1 -- note
      ;

      select 2 -- done;
      ;

      select 3;

      select 4;"
    `)
  })

  it("map insertion order does not change the sql", async () => {
    const entries = domain(
      'CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;'
    )
    const reversed = Object.fromEntries(Object.entries(entries).reverse())
    expect((await render(reversed)).sql).toBe((await render(entries)).sql)
  })
})
