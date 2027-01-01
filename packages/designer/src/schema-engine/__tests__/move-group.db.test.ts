import type { CompiledModel } from "simetra/compiler"
import type { ApplyDatabase } from "simetra/schema"
import { expect, it } from "vitest"
import {
  catalog,
  customTable,
  organization,
  scopedProject,
  uuid,
} from "../../../../simetra/test/support"
import { query } from "../../__tests__/support/db"
import {
  compiled,
  EMPTY,
  establish,
  inTarget,
  settle,
  useBuildPlanRoles,
  writer,
  type Json,
} from "./build-plan.support"
import {
  applyGroup,
  cat,
  col,
  ct,
  fromFile,
  idCol,
  moved,
  pass,
  planGroup,
  rehearseGroup,
  reportOf,
  u,
} from "./move-group.support"

/**
 * Група прийнятих таблиць переходить у види справжнім планом, репетицією й
 * застосуванням (спека промоції §5, §7.2). Рівень DB: значення, замки, права й
 * імена судить Postgres, а кроки після групи дає двигун.
 */
useBuildPlanRoles()

const orgProject = {
  ...scopedProject(),
  defaultSchema: "app",
  scopeKinds: scopedProject().scopeKinds.slice(0, 1),
}

/** Чужий запис, який пробує пройти перед `COMMIT` застосування. */
function racing(url: string, sql: string, seen: string[]): ApplyDatabase {
  return {
    statement: (t, text) => writer.statement(t, text),
    transaction: (t, end, fn) =>
      writer.transaction(t, end, async (tx) => {
        const value = await fn(tx)
        seen.push(
          await query(url, `set lock_timeout = '300ms'; ${sql}`).then(
            () => "written",
            (e: { code?: string }) => String(e.code)
          )
        )
        return value
      }),
  }
}

const root = {
  "project.meta.json": orgProject,
  [cat("Organization")]: organization({ id: uuid(7000) }),
}
const folders = customTable("Folder", {
  id: uuid(7001),
  physicalName: "folders",
  kindLabel: "folder",
  scope: "none",
  columns: [
    idCol(7010),
    col(7011, "orgId", "org_id", { type: "UUID", notNull: true }),
  ],
  primaryKey: { name: "folders_pkey", columns: ["id"] },
})
const itemRows = customTable("ItemRow", {
  id: uuid(7003),
  physicalName: "item_rows",
  kindLabel: "item_row",
  scope: "none",
  columns: [
    idCol(7030),
    col(7031, "itemId", "item_id", { type: "UUID", notNull: true }),
    col(7032, "sort", "sort", { type: "Integer" }),
    col(7033, "note", "note", { type: "Text" }),
  ],
  primaryKey: { name: "item_rows_pkey", columns: ["id"] },
  foreignKeys: [
    {
      name: "item_rows_item_fk",
      columns: ["itemId"],
      references: {
        object: { kind: "CustomTable", name: "Item" },
        columns: ["id"],
      },
      onDelete: "cascade",
    },
  ],
})
const item = (sections: Json[]) =>
  catalog("Item", {
    id: uuid(7002),
    physicalName: "item",
    kindLabel: "item",
    scope: "org",
    numbering: false,
    descriptionLength: 100,
    attributes: [col(7022, "folder", "folder", { type: "UUID" })],
    tabularSections: sections,
  })
const lines = {
  id: uuid(7003),
  name: "lines",
  physicalName: "item_lines",
  attributes: [col(7033, "note", "note", { type: "Text" })],
}
const scoped = async (): Promise<{
  before: CompiledModel
  after: CompiledModel
}> => ({
  before: await compiled({
    ...root,
    [ct("Folder")]: folders,
    [ct("Item")]: customTable("Item", {
      id: uuid(7002),
      physicalName: "items",
      kindLabel: "item",
      scope: "none",
      // Без ключа на джерело: його зняття саме взяло б ACCESS EXCLUSIVE
      columns: [
        idCol(7020),
        col(7021, "title", "title", { type: "Text", notNull: true }),
        col(7022, "folderId", "folder_id", { type: "UUID" }),
      ],
      primaryKey: { name: "items_pkey", columns: ["id"] },
    }),
    [ct("ItemRow")]: itemRows,
  }),
  after: await compiled({
    ...root,
    [ct("Folder")]: folders,
    [cat("Item")]: item([lines]),
  }),
})
const ITEMS = `
insert into app.organization (id, description) values ('${u(1)}', 'A'), ('${u(2)}', 'B');
insert into app.folders (id, org_id) values ('${u(11)}', '${u(1)}'), ('${u(12)}', '${u(2)}');
insert into app.items (id, title, folder_id) values ('${u(21)}', 'one', '${u(11)}'), ('${u(22)}', 'two', '${u(12)}');
insert into app.item_rows (id, item_id, sort, note) values
  ('${u(33)}', '${u(21)}', 5, 'tie-late'), ('${u(32)}', '${u(21)}', 5, 'tie-early'), ('${u(31)}', '${u(21)}', 9, 'last'),
  ('${u(34)}', '${u(21)}', null, 'no-order'), ('${u(35)}', '${u(22)}', 1, 'other');`
const itemGroup = [
  moved(
    "items",
    {
      id: "id",
      folder: "folder_id",
      description: "items.title",
      org_id: "parent.org_id",
    },
    {
      joins: [
        {
          alias: "parent",
          schema: "app",
          table: "folders",
          on: [{ column: "id", expression: "items.folder_id" }],
        },
      ],
    }
  ),
  moved(
    "item_rows",
    { id: "id", note: "note" },
    { order: [{ column: "sort", direction: "asc" }] }
  ),
]

it("takes the scope from a parent table, numbers tabular rows and holds the source until commit", async () => {
  const { before, after } = await scoped()
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    await query(url, ITEMS)

    // Рядок без джерела з'явився після репетиції: значення порожнє, відмова
    // названа, усе відкочено
    const checked = fromFile(await planGroup(url, after, itemGroup))
    const report = reportOf(checked, await rehearseGroup(url, checked, after))
    await query(
      url,
      `insert into app.items (id, title) values ('${u(23)}', 'orphan')`
    )
    expect(await applyGroup(url, checked, after, { report })).toMatchObject({
      status: "refused",
      diagnostics: [
        {
          code: "apply.promotion-rows",
          params: { items: "empty app.items (org_id): 1" },
        },
      ],
    })
    expect(
      await query(url, "select count(*)::int as n from app.items")
    ).toEqual([{ n: 3 }])
    await query(url, `delete from app.items where id = '${u(23)}'`)

    const foreign: string[] = []
    const artifact = await pass(url, after, itemGroup, {
      db: racing(
        url,
        `update app.folders set org_id = '${u(2)}' where id = '${u(11)}'`,
        foreign
      ),
    })
    expect(artifact.locks).toContainEqual({
      schema: "app",
      name: "folders",
      mode: "share",
    })
    expect(foreign).toEqual(["55P03"])
    expect(
      await query(
        url,
        "select id, org_id, description from app.item order by id"
      )
    ).toEqual([
      { id: u(21), org_id: u(1), description: "one" },
      { id: u(22), org_id: u(2), description: "two" },
    ])
    expect(
      await query(
        url,
        "select org_id, parent_id, line_number::int as line, note, simetra_old_sort as sort from app.item_lines order by parent_id, line_number"
      )
    ).toEqual(
      [
        [1, 21, 1, "tie-early", 5],
        [1, 21, 2, "tie-late", 5],
        [1, 21, 3, "last", 9],
        [1, 21, 4, "no-order", null],
        [2, 22, 1, "other", 1],
      ].map(([org, parent, line, note, sort]) => ({
        org_id: u(org as number),
        parent_id: u(parent as number),
        line,
        note,
        sort,
      }))
    )
  })
}, 300_000)

it("gives a tabular row the scope of an owner outside the group, held before the write", async () => {
  const before = await compiled({
    ...root,
    [cat("Item")]: item([]),
    [ct("ItemRow")]: {
      ...itemRows,
      foreignKeys: [
        {
          name: "item_rows_item_fk",
          columns: ["itemId"],
          references: { object: { kind: "Catalog", name: "Item" }, key: "ref" },
        },
      ],
    },
  })
  const after = await compiled({ ...root, [cat("Item")]: item([lines]) })
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    await query(
      url,
      `insert into app.organization (id, description) values ('${u(1)}', 'A'), ('${u(2)}', 'B');
       insert into app.item (id, org_id, description) values ('${u(21)}', '${u(1)}', 'one'), ('${u(22)}', '${u(2)}', 'two');
       insert into app.item_rows (id, item_id) values ('${u(31)}', '${u(21)}'), ('${u(32)}', '${u(22)}')`
    )
    const artifact = await pass(
      url,
      after,
      [moved("item_rows", { id: "id", note: "note" })],
      // Ключ на власника дістає каскад рядка ТЧ
      { allow: ["remove:app.item_rows"] }
    )
    // Зміна скоупу власника між записом рядка й `COMMIT` розвела б їх: власник
    // зайнятий ще до першого кроку, бо ключ на нього знімає група
    expect(artifact.locks).toContainEqual({
      schema: "app",
      name: "item",
      mode: "accessExclusive",
    })
    expect(
      await query(
        url,
        "select parent_id, org_id, line_number::int as line from app.item_lines order by parent_id"
      )
    ).toEqual([
      { parent_id: u(21), org_id: u(1), line: 1 },
      { parent_id: u(22), org_id: u(2), line: 1 },
    ])
  })
}, 300_000)

const ref = (name: string, kind = "Catalog") => ({
  type: "Ref",
  ref: { kind, name },
})
/** Вид поза групою: доступ до схеми ролям він відкрив іще до переходу. */
const anchor = { [cat("Anchor")]: catalog("Anchor", { id: uuid(7900) }) }
const link = (name: string, column: string, target: string) => ({
  name,
  columns: [column],
  references: {
    object: { kind: "CustomTable", name: target },
    columns: ["id"],
  },
})

it("moves a cycle of three tables, swaps names, and gives a neighbour the old value", async () => {
  const outside = (kind: "CustomTable" | "Catalog") =>
    customTable("Log", {
      id: uuid(7104),
      physicalName: "logs",
      kindLabel: "log",
      columns: [
        idCol(7140),
        col(7141, "redId", "red_id", { type: "UUID" }),
        col(7142, "size", "size", {
          type: kind === "Catalog" ? "BigInt" : "Integer",
        }),
      ],
      primaryKey: { name: "logs_pkey", columns: ["id"] },
      foreignKeys: [
        {
          name: "logs_red_fk",
          columns: ["redId"],
          references: {
            object: { kind, name: "Red" },
            ...(kind === "Catalog" ? { key: "ref" } : { columns: ["id"] }),
          },
        },
      ],
    })
  const adopted = (
    n: number,
    name: string,
    physicalName: string,
    to: string,
    rest: Json[]
  ) =>
    customTable(name, {
      id: uuid(n),
      physicalName,
      kindLabel: name.toLowerCase(),
      columns: [
        idCol(n * 10),
        col(n * 10 + 1, "next", "next_id", { type: "UUID" }),
        ...rest,
      ],
      primaryKey: { name: `${physicalName}_pkey`, columns: ["id"] },
      foreignKeys: [link(`${physicalName}_next_fk`, "next", to)],
    })
  const text = (n: number, name: string, rest: Json = {}) =>
    col(n, name, name, { type: "Text", ...rest })
  const files = {
    [ct("Red")]: adopted(7101, "Red", "red", "Blue", [
      text(71011 + 1, "a", { notNull: true, default: "'a0'::text" }),
      text(71012 + 1, "b"),
    ]),
    [ct("Blue")]: adopted(7102, "Blue", "blue", "Green", [text(71022, "code")]),
    [ct("Green")]: adopted(7103, "Green", "greens", "Red", []),
    [ct("Log")]: outside("CustomTable"),
  }
  const before = await compiled({ ...files, ...anchor })
  const kind = (
    n: number,
    name: string,
    physicalName: string,
    to: string,
    rest: Json[]
  ) =>
    catalog(name, {
      id: uuid(n),
      physicalName,
      kindLabel: name.toLowerCase(),
      numbering: false,
      descriptionLength: 100,
      attributes: [col(n * 10 + 1, "next", "next_id", ref(to)), ...rest],
    })
  const wanted = {
    [cat("Red")]: kind(7101, "Red", "blue", "Blue", [
      text(71012, "a"),
      text(71013, "b"),
      text(71014, "seen"),
    ]),
    [cat("Blue")]: kind(7102, "Blue", "red", "Green", [text(71022, "code")]),
    [cat("Green")]: kind(7103, "Green", "green", "Red", []),
    [ct("Log")]: outside("Catalog"),
    ...anchor,
  }
  const after = await compiled(wanted)
  const group = [
    moved(
      "red",
      {
        id: "id",
        next_id: "next_id",
        a: "b",
        b: "red.a",
        description: "'red ' || a",
        seen: "n.code",
      },
      {
        joins: [
          {
            alias: "n",
            schema: "app",
            table: "blue",
            on: [{ column: "id", expression: "red.next_id" }],
          },
        ],
      }
    ),
    moved("blue", {
      id: "id",
      next_id: "next_id",
      description: "code",
      // Джерело сусіда саме міняє значення
      code: "'NEW-' || blue.code",
    }),
    moved("greens", { id: "id", next_id: "next_id", description: "'g'" }),
  ]
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    await query(
      url,
      `insert into app.red (id, a, b) values ('${u(1)}', 'one', 'two');
       insert into app.blue (id, code) values ('${u(2)}', 'c');
       insert into app.greens (id, next_id) values ('${u(3)}', '${u(1)}');
       update app.red set next_id = '${u(2)}'; update app.blue set next_id = '${u(3)}';
       insert into app.logs (id, red_id, size) values ('${u(4)}', '${u(1)}', 5)`
    )
    // Порядок таблиць опису кроків не міняє
    const steps = async (tables: typeof group) =>
      fromFile(await planGroup(url, after, tables)).steps.map((s) => s.sql)
    expect(await steps([...group].reverse())).toEqual(await steps(group))
    const artifact = await pass(url, after, group, {
      // Старе типове значення колонки дозволу не просить: marker його знає під
      // старою назвою
      allow: ["remove:app.red"],
    })
    expect(artifact.steps.map((s) => s.sql)).toContain(
      'ALTER TABLE "app"."blue" ALTER COLUMN "b" DROP DEFAULT'
    )
    // Ключ ззовні на збережений первинний ключ переходу не помітив
    expect(artifact.steps.filter((s) => s.sql.includes("logs_red_fk"))).toEqual(
      []
    )
    expect(artifact.group?.tables.map((t) => [t.from, t.to])).toEqual([
      ["blue", "red"],
      ["greens", "green"],
      ["red", "blue"],
    ])
    expect(
      await query(
        url,
        "select r.id, r.a, r.b, r.seen, r.description, b.code, b.id as blue, g.id as green, g.next_id = r.id as closed from app.blue r join app.red b on b.id = r.next_id join app.green g on g.id = b.next_id"
      )
    ).toEqual([
      {
        id: u(1),
        a: "two",
        b: "one",
        seen: "c",
        description: "red one",
        code: "NEW-c",
        blue: u(2),
        green: u(3),
        closed: true,
      },
    ])
  })
}, 300_000)

it("changes the key of a published register; a deferred column holds nothing", async () => {
  const audit = customTable("Audit", {
    id: uuid(7202),
    physicalName: "audits",
    kindLabel: "audit",
    columns: [idCol(7220)],
    primaryKey: { name: "audits_pkey", columns: ["id"] },
  })
  const raw = (n: number, name: string, pgType: string, rest: Json = {}) =>
    col(n, name, name, { type: "Raw", pgType, ...rest })
  const value = { type: "Numeric", precision: 15, scale: 4 }
  const before = await compiled({
    ...anchor,
    "sql/app/domains.sql":
      "CREATE DOMAIN app.nn AS text NOT NULL;\nCREATE DOMAIN app.money AS numeric(10,2) DEFAULT 1.5 NOT NULL;",
    [ct("Rate")]: customTable("Rate", {
      id: uuid(7201),
      physicalName: "rates",
      kindLabel: "rate",
      columns: [
        idCol(7210),
        col(7211, "currency", "currency", { type: "Text", notNull: true }),
        col(7212, "zone", "zone", { type: "Integer", notNull: true }),
        col(7213, "value", "value", value),
        raw(7214, "nn", "app.nn", { default: "'x'::text" }),
        raw(7215, "money", "app.money"),
        col(7216, "n", "n", {
          type: "Integer",
          notNull: true,
          identity: "always",
        }),
        col(7217, "total", "total", {
          type: "Numeric",
          generated: { expression: "(value * (2)::numeric)" },
        }),
      ],
      primaryKey: { name: "rates_pkey", columns: ["id"] },
      uniques: [{ name: "rates_key", columns: ["currency", "zone"] }],
    }),
    [ct("Audit")]: audit,
  })
  const after = await compiled({
    ...anchor,
    "information-registers/Rate/Rate.meta.json": {
      id: uuid(7201),
      kind: "InformationRegister",
      name: "Rate",
      physicalName: "rate",
      kindLabel: "rate",
      dimensions: [
        col(7211, "currency", "currency", { type: "String", length: 3 }),
        col(7212, "zone", "zone", { type: "Integer" }),
      ],
      resources: [col(7213, "value", "value", value)],
    },
    [ct("Audit")]: audit,
  })
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    await query(
      url,
      `insert into app.rates (id, currency, zone, value) values ('${u(1)}', 'EUR', 1, 1.5), ('${u(2)}', 'EUR', 2, 2.5);
       create table app.hits (id integer, rate_id uuid constraint hits_rate_fk references app.rates (id)) partition by range (id);
       create table app.hits_1 partition of app.hits for values from (1) to (10);
       create publication move_group for table app.rates;`
    )
    await settle(url)
    await pass(
      url,
      after,
      [moved("rates", { zone: "zone", value: "value", currency: "currency" })],
      {
        allow: [
          "remove:app.hits",
          "remove:app.rates",
          'DROP TABLE "app"."hits_1"',
          'DROP TABLE "app"."hits"',
        ],
      }
    )
    expect(
      await query(
        url,
        `select currency, zone, simetra_old_id as id, simetra_old_currency as old, simetra_old_nn as nn, simetra_old_money as money, simetra_old_n as n, simetra_old_total::float as total from app.rate order by zone`
      )
    ).toEqual([
      {
        currency: "EUR",
        zone: 1,
        id: u(1),
        old: "EUR",
        nn: "x",
        money: "1.50",
        n: 1,
        total: 3,
      },
      {
        currency: "EUR",
        zone: 2,
        id: u(2),
        old: "EUR",
        nn: "x",
        money: "1.50",
        n: 2,
        total: 5,
      },
    ])
    // Відкладена колонка нового запису не спиняє, а новий ключ — тримає
    const insert =
      "insert into app.rate (currency, zone, value) values ('USD', 1, 1)"
    await query(url, insert)
    await expect(query(url, insert)).rejects.toThrow(/rate_currency_zone_key/)
  })
}, 300_000)

it("drops every old rule, keeps the old values aside and lets a new attribute take the old name", async () => {
  const good = (extra: Json[] = []) =>
    catalog("Good", {
      id: uuid(7401),
      physicalName: "good",
      kindLabel: "good",
      numbering: false,
      descriptionLength: 100,
      attributes: [
        // Ім'я `price` бере новий реквізит, стара колонка відходить
        col(7412, "price", "price", {
          type: "Numeric",
          precision: 10,
          scale: 2,
        }),
        col(7413, "day", "day", { type: "DateTime" }),
        ...extra,
      ],
    })
  const view = (table: string) => ({
    "sql/app/good-prices.sql": `CREATE VIEW app.good_prices WITH (security_invoker = true) AS SELECT id, price FROM app.${table};`,
  })
  const before = await compiled({
    ...anchor,
    ...view("goods"),
    [ct("Good")]: customTable("Good", {
      id: uuid(7401),
      physicalName: "goods",
      kindLabel: "good",
      columns: [
        idCol(7410),
        col(7411, "title", "title", { type: "Text", notNull: true }),
        col(7412, "price", "price", {
          type: "Numeric",
          precision: 12,
          scale: 3,
          notNull: true,
        }),
        col(7413, "day", "day", { type: "Date" }),
        col(7414, "legacy", "legacy", { type: "Integer", notNull: true }),
      ],
      primaryKey: { name: "goods_pkey", columns: ["id"] },
      uniques: [{ name: "goods_title_key", columns: ["title"] }],
      checks: [{ name: "goods_price_check", expression: "price > 0" }],
    }),
  })
  const after = await compiled({
    ...anchor,
    ...view("good"),
    [cat("Good")]: good(),
  })
  const withLegacy = await compiled({
    ...anchor,
    ...view("good"),
    [cat("Good")]: good([col(7420, "legacy", "legacy", { type: "Integer" })]),
  })
  const group = [
    moved("goods", {
      id: "id",
      description: "goods.title",
      price: "price",
      day: "goods.day::timestamp AT TIME ZONE 'Europe/Kyiv'",
    }),
  ]
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    // Пояс бази не сміє зсунути значення
    await query(
      url,
      `alter database "${new URL(url).pathname.slice(1)}" set timezone = 'America/New_York'`
    )
    await query(
      url,
      `insert into app.goods values ('${u(1)}', 'G', 1.255, '2026-07-15', 7);
       create table app.goods_log (id uuid);
       alter table app.goods add constraint goods_legacy_excl exclude using btree (legacy with =);
       create index goods_legacy_idx on app.goods (legacy);
       create index goods_part_idx on app.goods (title) where legacy > 0;
       create index goods_expr_idx on app.goods (lower(title));
       create rule goods_rule as on update to app.goods do also insert into app.goods_log values (new.id);
       create function app.goods_stop() returns trigger language plpgsql as $$begin raise exception 'old trigger'; end$$;
       create trigger goods_stop before update on app.goods for each row execute function app.goods_stop();
       create policy goods_policy on app.goods using (legacy > 0)`
    )
    await settle(url)
    const artifact = await pass(url, after, group, {
      allow: ["remove:app.goods", 'DROP TABLE "app"."goods_log"'],
      // `1.255` стає `1.26`
      loss: ["loss:app.goods.price"],
    })
    const rows = (columns: string) =>
      query(url, `select ${columns} from app.good`)
    expect(
      await rows(
        "price::text, day at time zone 'UTC' || '' as day, simetra_old_price::text as old, simetra_old_legacy as legacy"
      )
    ).toEqual([
      { price: "1.26", day: "2026-07-14 21:00:00", old: "1.255", legacy: 7 },
    ])
    expect(await query(url, "select price::text from app.good_prices")).toEqual(
      [{ price: "1.26" }]
    )
    expect(
      artifact.group?.tables[0]?.deferred.map((c) => [c.to, c.use])
    ).toEqual([
      ["simetra_old_title", "taken"],
      ["simetra_old_price", "taken"],
      ["simetra_old_day", "read"],
      ["simetra_old_legacy", "unused"],
    ])

    // Наступна модель бере ім'я відкладеної: значень вона не дістає
    await establish(url, withLegacy)
    expect(await rows("legacy, simetra_old_legacy as old")).toEqual([
      { legacy: null, old: 7 },
    ])
  })
}, 300_000)

it("gives one content hash on a copy and on its target, another one for another plan", async () => {
  const adopted = (n: number, name: string, physicalName: string) =>
    customTable(name, {
      id: uuid(n),
      physicalName,
      kindLabel: name.toLowerCase(),
      columns: [
        idCol(n * 10),
        col(n * 10 + 1, "title", "title", { type: "Text", notNull: true }),
        col(n * 10 + 2, "rank", "rank", { type: "Integer" }),
        col(n * 10 + 3, "state", "state", { type: "String", length: 9 }),
        col(n * 10 + 4, "mark", "mark", { type: "Raw", pgType: "app.mark" }),
      ],
      primaryKey: { name: `${physicalName}_pkey`, columns: ["id"] },
    })
  const kind = (n: number, name: string, physicalName: string) =>
    catalog(name, {
      id: uuid(n),
      physicalName,
      kindLabel: name.toLowerCase(),
      descriptionLength: 100,
      attributes: [
        col(n * 10 + 2, "rank", "rank", { type: "Integer" }),
        col(n * 10 + 3, "state", "state", { type: "String", length: 9 }),
        col(n * 10 + 4, "mark", "mark", { type: "Text" }),
      ],
    })
  const old = {
    [ct("Case")]: adopted(7501, "Case", "cases"),
    [ct("Tray")]: adopted(7502, "Tray", "trays"),
  }
  const mark = { "sql/app/mark.sql": "CREATE DOMAIN app.mark AS varchar(9);" }
  const before = await compiled({ ...anchor, ...mark, ...old })
  const onlyCase = await compiled({
    ...anchor,
    ...mark,
    [cat("Case")]: kind(7501, "Case", "case_file"),
    [ct("Tray")]: old[ct("Tray")],
  })
  const both = await compiled({
    ...anchor,
    [cat("Case")]: kind(7501, "Case", "case_file"),
    [cat("Tray")]: kind(7502, "Tray", "tray"),
  })
  const table = (name: string, prefix = "C") =>
    moved(name, {
      id: "id",
      code: `'${prefix}-' || rank`,
      description: "title",
      rank: "rank",
      state: "state",
      mark: "mark",
    })
  const group = [table("cases"), table("trays")]
  /** Правила в першому друку: `varchar IN (…)` у кожному місці, де вираз може бути. */
  const RULES = `
alter table app.cases add constraint cases_state check (state in ('a', 'b'));
create unique index cases_state_idx on app.cases (state) where state in ('a', 'b');
create function app.seen() returns trigger language plpgsql as $$begin return new; end$$;
create trigger cases_seen before insert on app.cases for each row
  when (new.state in ('a', 'b')) execute function app.seen();
alter domain app.mark add constraint mark_check check (value in ('a', 'b'));`
  const prints = (url: string) =>
    query<{ name: string; def: string }>(
      url,
      `select conname as name, pg_get_constraintdef(oid) as def from pg_constraint where conname in ('cases_state', 'mark_check')
       union all select 'cases_state_idx', pg_get_indexdef('app.cases_state_idx'::regclass)
       union all select tgname, pg_get_triggerdef(oid) from pg_trigger where tgname = 'cases_seen'
       order by 1`
    )
  /** Так само відтворює базу `pg_dump`: з її друку. */
  const recreate = async (url: string) => {
    const [seen, state, index, domain] = (await prints(url)).map((p) => p.def)
    await query(
      url,
      `alter table app.cases drop constraint cases_state, add constraint cases_state ${state!};
       drop index app.cases_state_idx; ${index!};
       drop trigger cases_seen on app.cases; ${seen!};
       alter domain app.mark drop constraint mark_check; alter domain app.mark add constraint mark_check ${domain!}`
    )
  }
  /** План групи на своїй базі з `rows` рядками. */
  const planOn = (
    rows: number,
    more: (url: string) => Promise<void> = async () => {}
  ) =>
    inTarget(EMPTY, async (url) => {
      await establish(url, before)
      await query(
        url,
        `insert into app.cases select gen_random_uuid(), 'case ' || n, n from generate_series(1, ${rows}) n;
         insert into app.trays select gen_random_uuid(), 'tray ' || n, n from generate_series(2, ${rows}) n;`
      )
      await query(url, RULES)
      const first = await prints(url)
      await more(url)
      // Передумова: друк копії справді інший, ніж у цілі
      const now = await prints(url)
      expect(now.map((p, i) => p.def === first[i]!.def)).toEqual(
        now.map(() => rows !== 1)
      )
      await settle(url)
      return fromFile(await planGroup(url, both, group))
    })

  const target = await planOn(40)
  const copy = await planOn(1, async (url) => {
    await recreate(url)
    await settle(url)
    const base = await planGroup(url, both, group)
    const hash = fromFile(base).contentHash
    const other = async (
      model: CompiledModel,
      tables: typeof group
    ): Promise<string> =>
      fromFile(await planGroup(url, model, tables)).contentHash
    // Ті самі кроки, інший лише вираз
    expect(await other(both, [table("cases", "D"), group[1]!])).not.toBe(hash)
    expect(await other(onlyCase, [group[0]!])).not.toBe(hash)
  })
  // Кроки, що читають номери, версії й рядки цілі, у плані справді є
  expect([...new Set(target.steps.map((s) => s.origin))]).toEqual([
    "group",
    "engine",
    "numbering",
    "versions",
  ])
  expect(copy.ledgerHead).not.toBeNull()
  expect(copy.ledgerHead).not.toBe(target.ledgerHead)
  expect(copy.planHash).not.toBe(target.planHash)
  expect(
    target
      .groupRules!.lost.filter(
        (r) => r.table === "cases" && /state|seen|mark/.test(r.name)
      )
      .map((r) => r.name)
  ).toEqual(["cases_state", "mark_check", "cases_seen", "cases_state_idx"])
  expect(copy.groupRules!.lost).toEqual(target.groupRules!.lost)
  expect(copy.contentHash).toBe(target.contentHash)
}, 300_000)
