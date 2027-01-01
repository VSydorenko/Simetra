import {
  BACKFILL_SETTINGS,
  DATA_SETTINGS,
  withLocalSettings,
  type ApplyTransaction,
  type GroupRows,
  type PlanArtifact,
  type RowFinding,
} from "simetra/schema"
import { expect, it } from "vitest"
import {
  catalog,
  customTable,
  numerator,
  organization,
  scopedProject,
  uuid,
} from "../../../../simetra/test/support"
import { query } from "../../__tests__/support/db"
import {
  codes,
  compiled,
  dbs,
  EMPTY,
  establish,
  inTarget,
  useBuildPlanRoles,
  writer,
} from "./build-plan.support"
import {
  cat,
  col,
  ct,
  fromFile,
  idCol,
  moved,
  planGroup,
  u,
} from "./move-group.support"

/**
 * Звірка рядків групи (спека промоції §8.2) справжнім планом. Рівень DB: чи
 * перевірка бачить саме ті рядки, які відхилила б база, знає лише Postgres.
 */
useBuildPlanRoles()

const ref = (kind: string, name: string) => ({
  type: "Ref",
  ref: { kind, name },
})
const numbered = (n: number, name: string) =>
  numerator(name, {
    id: uuid(n),
    numberType: "String",
    numberLength: 3,
    numberPeriodicity: "None",
  })
const codesOf = { numerator: { kind: "Numerator", name: "Codes" } }
const common = {
  "project.meta.json": {
    ...scopedProject(),
    defaultSchema: "app",
    scopeKinds: scopedProject().scopeKinds.slice(0, 1),
  },
  "numerators/Codes/Codes.meta.json": numbered(7600, "Codes"),
  "numerators/Other/Other.meta.json": numbered(7609, "Other"),
  [cat("Organization")]: organization({ id: uuid(7601) }),
  // Поза групою: спільний нумератор і ціль складеного ключа скоупу
  [cat("Peer")]: catalog("Peer", {
    id: uuid(7602),
    scope: "org",
    ...codesOf,
  }),
  [ct("Folder")]: customTable("Folder", {
    id: uuid(7603),
    physicalName: "folders",
    kindLabel: "folder",
    scope: "none",
    columns: [idCol(7630), col(7631, "orgId", "org_id", { type: "UUID" })],
    primaryKey: { name: "folders_pkey", columns: ["id"] },
  }),
}
const old = (
  n: number,
  name: string,
  physicalName: string,
  columns: unknown[]
) =>
  customTable(name, {
    id: uuid(n),
    physicalName,
    kindLabel: name.toLowerCase(),
    scope: "none",
    columns: [idCol(n * 10), ...columns],
    primaryKey: { name: `${physicalName}_pkey`, columns: ["id"] },
  })
/** Поза групою: цей самий план переводить його в спільний нумератор. */
const late = (name: string) => ({
  [cat("Late")]: catalog("Late", {
    id: uuid(7610),
    scope: "org",
    numerator: { kind: "Numerator", name },
  }),
})
const string = (length: number) => ({ type: "String", length })
const text = { type: "Text" }
const at = (day: number) =>
  `2026-01-${String(day).padStart(2, "0")}T00:00:00+00:00`
const log = (foreignKeys: unknown[]) => ({
  ...old(7608, "Log", "logs", [col(15, "itemId", "item_id", { type: "UUID" })]),
  foreignKeys,
})

const models = async () => ({
  before: await compiled({
    ...common,
    ...late("Other"),
    [ct("Node")]: old(7611, "Node", "nodes", [
      col(30, "grp", "grp", { type: "Boolean", notNull: true }),
      col(31, "up", "up", { type: "UUID" }),
      col(32, "size", "size", { type: "Integer" }),
      col(33, "must", "must", { type: "Integer" }),
      col(34, "day", "day", { type: "Date" }),
      col(35, "uid", "uid", { type: "UUID" }),
      col(36, "doc", "doc", { type: "Json" }),
      col(37, "digits", "digits", text),
    ]),
    [ct("NodeRow")]: old(7612, "NodeRow", "node_rows", [
      col(38, "nodeId", "node_id", { type: "UUID", notNull: true }),
    ]),
    [ct("Item")]: old(7604, "Item", "items", [
      col(1, "title", "title", { ...text, notNull: true }),
      col(2, "folderId", "folder_id", { type: "UUID" }),
      col(3, "price", "price", text),
      col(4, "size", "size", { type: "Numeric", precision: 9, scale: 2 }),
      col(5, "code", "code", text),
      col(6, "tag", "tag", text),
      col(7, "level", "level", { type: "Integer" }),
      col(8, "peerId", "peer_id", { type: "UUID" }),
      col(9, "brandId", "brand_id", { type: "UUID" }),
      col(10, "extra", "extra", { type: "Json" }),
    ]),
    [ct("Log")]: log([]),
    [ct("ItemRow")]: old(7605, "ItemRow", "item_rows", [
      col(11, "itemId", "item_id", { type: "UUID", notNull: true }),
      col(12, "note", "note", text),
    ]),
    [ct("Rate")]: old(7606, "Rate", "rates", [
      col(13, "zone", "zone", { type: "Integer", notNull: true }),
      col(14, "at", "at", { type: "DateTime", notNull: true }),
    ]),
  }),
  after: await compiled({
    ...common,
    ...late("Codes"),
    [cat("Node")]: catalog("Node", {
      id: uuid(7611),
      physicalName: "node",
      kindLabel: "node",
      scope: "none",
      numbering: false,
      hierarchyType: "FoldersAndItems",
      attributes: [
        col(32, "size", "size", { type: "Integer" }),
        col(33, "must", "must", { type: "Integer", required: true }),
        // Типове значення нової колонки групам не належить
        col(39, "extra", "extra", { type: "Integer", defaultValue: 5 }),
        col(34, "day", "day", string(4)),
        col(35, "uid", "uid", string(8)),
        col(36, "doc", "doc", string(5)),
        col(37, "whole", "whole", { type: "Integer" }),
        col(40, "price", "price", { type: "Numeric", precision: 6, scale: 2 }),
        col(41, "huge", "huge", { type: "Numeric" }),
        col(42, "same", "same", { type: "Json" }),
      ],
      tabularSections: [
        {
          id: uuid(7612),
          name: "rows",
          physicalName: "node_lines",
          attributes: [],
        },
      ],
    }),
    [ct("Log")]: log([
      {
        name: "logs_item_fk",
        columns: ["itemId"],
        references: { object: { kind: "Catalog", name: "Item" }, key: "ref" },
      },
    ]),
    // Цей самий план створює таблицю: рядків у ній немає
    [cat("Brand")]: catalog("Brand", {
      id: uuid(7607),
      scope: "org",
      numbering: false,
    }),
    [cat("Item")]: catalog("Item", {
      id: uuid(7604),
      physicalName: "item",
      kindLabel: "item",
      scope: "org",
      ...codesOf,
      descriptionLength: 5,
      attributes: [
        col(3, "price", "price", { type: "Numeric", precision: 6, scale: 2 }),
        col(4, "size", "size", { type: "Integer" }),
        col(6, "tag", "tag", { type: "String", length: 9, required: true }),
        col(7, "level", "level", { type: "Integer", minValue: 0 }),
        col(8, "peer", "peer", ref("Catalog", "Peer")),
        col(9, "brand", "brand", ref("Catalog", "Brand")),
        col(21, "amount", "amount", { type: "Integer" }),
      ],
      tabularSections: [
        {
          id: uuid(7605),
          name: "lines",
          physicalName: "item_lines",
          attributes: [col(12, "note", "note", text)],
        },
      ],
    }),
    "information-registers/Rate/Rate.meta.json": {
      id: uuid(7606),
      kind: "InformationRegister",
      name: "Rate",
      physicalName: "rate",
      kindLabel: "rate",
      scope: "none",
      periodicity: "Month",
      dimensions: [col(13, "zone", "zone", { type: "Integer" })],
      resources: [],
    },
  }),
})
const NODE = {
  id: "id",
  description: "'n'",
  is_folder: "grp",
  parent_id: "up",
  size: "size",
  must: "must",
  day: "day",
  uid: "uid",
  doc: "doc",
  whole: "CASE WHEN digits LIKE '%.%' THEN NULL ELSE digits END",
  price: "digits",
  huge: "CASE must WHEN 9 THEN '1.7976931348623157e308'::float8 WHEN 1 THEN 0.5 END",
  same: "doc::json",
}
const group = [
  moved("nodes", NODE),
  moved("node_rows", { id: "id", parent_id: "node_id" }),
  moved(
    "items",
    {
      id: "id",
      description: "title",
      org_id: "f.org_id",
      code: "code",
      price: "price",
      size: "size",
      tag: "tag",
      level: "level",
      peer: "peer_id",
      brand: "brand_id",
      amount: "(extra -> 'amount')",
    },
    {
      joins: [
        {
          alias: "f",
          schema: "app",
          table: "folders",
          on: [{ column: "id", expression: "items.folder_id" }],
        },
      ],
    }
  ),
  moved("item_rows", { id: "id", parent_id: "item_id", note: "note" }),
  moved("rates", { zone: "zone", period: '"at"' }),
]
/** Ваду рядка `items` називає його `title`. */
const ITEMS = `
insert into app.organization (id, description) values ('${u(1)}', 'A'), ('${u(2)}', 'B');
insert into app.folders (id, org_id) values ('${u(11)}', '${u(1)}'), ('${u(12)}', '${u(2)}');
insert into app.peer (id, org_id, description, code) values ('${u(41)}', '${u(1)}', 'pa', '010');
insert into app.items (id, title, folder_id, price, size, code, tag, level, peer_id, brand_id, extra) values
  ('${u(20)}', 'good', '${u(11)}', '5.00', 3, '001', 'ok', 1, '${u(41)}', null, '{"amount": 7}'),
  ('${u(21)}', 'loss', '${u(11)}', '5', 2.5, '002', 'ok', 0, null, null, '{"amount": 7.6}'),
  ('${u(22)}', 'unfit', '${u(11)}', 'abc', 3, '003', 'ok', 1, null, null, null),
  ('${u(23)}', 'null', '${u(11)}', null, null, '004', null, null, null, null, null),
  ('${u(24)}', 'blank', '${u(11)}', null, null, '005', '  ', null, null, null, null),
  ('${u(25)}', 'twin', '${u(11)}', null, null, '006', 'ok', null, null, null, null),
  ('${u(26)}', 'twin', '${u(11)}', null, null, '006', 'ok', null, null, null, null),
  ('${u(27)}', 'peer', '${u(11)}', null, null, '010', 'ok', null, null, null, null),
  ('${u(28)}', 'join', '${u(99)}', null, null, '007', 'ok', null, null, null, null),
  ('${u(29)}', 'scope', '${u(12)}', null, null, '001', 'ok', null, '${u(41)}', null, null),
  ('${u(30)}', 'brand', '${u(12)}', null, null, '002', 'ok', null, null, '${u(97)}', null),
  ('${u(31)}', 'rule', '${u(12)}', null, null, '003', 'ok', -1, null, null, null),
  ('${u(32)}', 'last', '${u(12)}', null, null, '999', 'ok', null, null, null, null);
insert into app.item_rows (id, item_id, note) values ('${u(51)}', '${u(20)}', 'x'), ('${u(52)}', '${u(20)}', 'y'), ('${u(53)}', '${u(98)}', 'orphan');
insert into app.late (id, org_id, description, code) values ('${u(42)}', '${u(1)}', 'late', '004');
insert into app.nodes (id, grp, up, size, must, day, uid, doc, digits) values
  ('${u(80)}', true, null, null, null, null, null, null, null),
  ('${u(81)}', true, '${u(80)}', 1, null, null, null, null, null),
  ('${u(82)}', false, '${u(80)}', 1, 1, null, null, '"ab"', '5'),
  ('${u(83)}', false, '${u(82)}', 1, 1, null, null, null, ' +5.50'),
  ('${u(84)}', false, null, 1, null, null, null, null, null),
  ('${u(85)}', false, null, 1, 1, '2026-01-02', null, null, null),
  ('${u(86)}', false, null, 1, 1, null, '${u(86)}', null, null),
  ('${u(87)}', false, null, 1, 1, null, null, '{"a": 1}', null),
  ('${u(88)}', false, null, 1, 1, null, null, null, '007'),
  ('${u(89)}', false, null, 1, 1, null, null, null, '5.678'),
  ('${u(90)}', false, null, 1, 9, null, null, null, null);
insert into app.node_rows (id, node_id) values ('${u(91)}', '${u(80)}'), ('${u(92)}', '${u(82)}');
insert into app.logs (id, item_id) values ('${u(71)}', '${u(20)}'), ('${u(72)}', '${u(96)}');
insert into app.rates (id, zone, at) values
  ('${u(61)}', 1, '2026-01-01T00:00:00Z'), ('${u(62)}', 1, '2026-01-01T00:00:00Z'), ('${u(63)}', 2, '2026-01-15T00:00:00Z');`

const findingsOf = async (
  tx: ApplyTransaction,
  rows: GroupRows,
  query: "sql" | "rest"
): Promise<unknown[]> => {
  const out: unknown[] = []
  for (const c of rows.checks) {
    const sql = c[query]
    if (sql === null) continue
    const found = await withLocalSettings(
      tx,
      // Запит людини йде під налаштуваннями, які `plan` показує поруч
      query === "rest" || c.data === "compute"
        ? DATA_SETTINGS
        : BACKFILL_SETTINGS,
      () => tx.query<RowFinding>(sql)
    )
    for (const { key, was } of found)
      out.push([
        c.kind,
        c.table.name,
        c.columns.join(),
        Number(String(key.id).slice(-2)),
        was,
      ])
  }
  return out
}
/** Порядок полів `jsonb` про рядок нічого не каже. */
const sorted = (rows: unknown[]) =>
  rows
    .map((r) =>
      JSON.stringify(r, (_, v: unknown) =>
        typeof v === "object" && v !== null && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort())
          : v
      )
    )
    .sort()

/** Звірка на базі, яку вона не міняє. */
const judge = (
  url: string,
  artifact: PlanArtifact,
  compute: readonly string[],
  query: "sql" | "rest" = "sql"
) =>
  writer.transaction({ url }, "rollback", async (tx) => {
    for (const sql of compute)
      await withLocalSettings(tx, DATA_SETTINGS, () => tx.query(sql))
    return sorted(await findingsOf(tx, artifact.groupRows!, query))
  })

it("names every row the desired state would refuse, and the query for a person gives the same", async () => {
  const { before, after } = await models()
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    const empty = fromFile(await planGroup(url, after, group))
    await query(url, ITEMS)
    // Планових відмов за рядками немає: усі вади називає один список
    const onCopy = new Set<string>()
    const outcome = await planGroup(url, after, group, dbs.reader, {
      statement: (t, sql) => dbs.scratch.statement(t, sql),
      transaction: (t, end, fn) =>
        dbs.scratch.transaction(t, end, (tx) =>
          fn({
            query: (sql, values) => {
              onCopy.add(sql)
              return tx.query(sql, values)
            },
            extract: (...args) => tx.extract(...args),
          })
        ),
    })
    expect(codes(outcome)).toEqual(["plan.schema-only-proof"])
    const artifact = fromFile(outcome)
    const rows = artifact.groupRows!
    expect(artifact.contentHash).toBe(empty.contentHash)
    expect(rows).toEqual(empty.groupRows)
    // Негодящий запит мусить упасти на плані: копія доказу виконала кожен
    const queries = [
      ...rows.byRow,
      ...rows.checks.flatMap((c) =>
        c.rest === null ? [c.sql] : [c.sql, c.rest]
      ),
    ]
    expect(queries.filter((sql) => !onCopy.has(sql))).toEqual([])
    const steps = artifact.steps
      .filter((s) => s.data === "compute")
      .map((s) => s.sql)

    const rest = [
      ["loss", "items", "size", 21, { size: 2.5 }],
      ["loss", "items", "amount", 21, { amount: 7.6 }],
      ["loss", "nodes", "day", 85, { day: "2026-01-02" }],
      ["loss", "nodes", "uid", 86, { uid: u(86) }],
      ["loss", "nodes", "doc", 87, { doc: { a: 1 } }],
      ["loss", "nodes", "whole", 88, { whole: "007" }],
      ["loss", "nodes", "price", 88, { price: "007" }],
      ["loss", "nodes", "price", 89, { price: "5.678" }],
      ["loss", "nodes", "huge", 90, { huge: 1.7976931348623157e308 }],
      [
        "violation",
        "nodes",
        "is_folder,size",
        81,
        { is_folder: true, size: 1 },
      ],
      ["violation", "nodes", "parent_id", 83, { parent_id: u(82) }],
      ["empty", "nodes", "must", 84, { is_folder: false, must: null }],
      ["violation", "node_rows", "parent_id", 91, { parent_id: u(80) }],
      // Сусід поза групою дістає спільний нумератор цим самим планом
      ["duplicate", "items", "code", 23, { id: u(23), code: "004" }],
      ["empty", "items", "tag", 23, { tag: null }],
      ["empty", "items", "tag", 24, { tag: "  " }],
      ["duplicate", "items", "code", 25, { id: u(25), code: "006" }],
      ["duplicate", "items", "code", 26, { id: u(26), code: "006" }],
      ["duplicate", "items", "code", 27, { id: u(27), code: "010" }],
      ["missingJoin", "items", "org_id", 28, { id: u(99) }],
      ["empty", "items", "org_id", 28, { org_id: null }],
      [
        "missingReference",
        "items",
        "org_id,peer",
        29,
        { peer: u(41), org_id: u(2) },
      ],
      [
        "missingReference",
        "items",
        "org_id,brand",
        30,
        { brand: u(97), org_id: u(2) },
      ],
      ["violation", "items", "level", 31, { level: -1 }],
      ["violation", "items", "code", 32, { id: u(32), code: "999" }],
      // Рядок без власника: скоуп йому взяти нізвідки
      ["empty", "item_rows", "org_id", 53, { org_id: null }],
      ["duplicate", "rates", "zone,period", 61, { zone: 1, period: at(1) }],
      ["duplicate", "rates", "zone,period", 62, { zone: 1, period: at(1) }],
      ["violation", "rates", "period", 63, { period: at(15) }],
      // Ключ ззовні, який план ставить на таблицю групи
      ["missingReference", "logs", "item_id", 72, { item_id: u(96) }],
    ]
    expect(
      rows.checks.flatMap((c) => (c.period === undefined ? [] : [c.period]))
    ).toEqual([{ periodicity: "Month", timezone: "UTC" }])
    // Вираз падає на рядку 22, тож значення — по одному рядку
    await expect(judge(url, artifact, steps)).rejects.toMatchObject({
      sqlstate: "22P02",
    })
    expect(await judge(url, artifact, rows.byRow)).toEqual(
      sorted([...rest, ["unfit", "items", "price", 22, { price: "abc" }]])
    )
    await query(url, `update app.items set price = null where id = '${u(22)}'`)
    const judged = await judge(url, artifact, steps)
    expect(judged).toEqual(sorted(rest))
    expect(await judge(url, artifact, rows.byRow)).toEqual(judged)
    expect(await judge(url, artifact, [], "rest")).toEqual(judged)
  })
}, 300_000)

/**
 * Ціна звірки: рядки тимчасової таблиці планувальник оцінює без статистики, а
 * звірка йде під замками застосування. Посилання й скоуп обидва обчислені —
 * форма, на якій план ставав квадратичним.
 */
it("stays linear on many rows when the reference and the scope are computed", async () => {
  const columns = (n: number) => [
    col(n, "folderId", "folder_id", { type: "UUID" }),
    col(n + 1, "twinId", "twin_id", { type: "Text" }),
  ]
  const before = await compiled({
    ...common,
    [ct("Item")]: old(7604, "Item", "items", columns(1)),
    [ct("ItemRow")]: old(7605, "ItemRow", "item_rows", [
      col(5, "itemId", "item_id", { type: "Text" }),
      col(6, "twinId", "twin_id", { type: "Text" }),
    ]),
  })
  const twin = { ...ref("Catalog", "Item") }
  const after = await compiled({
    ...common,
    [cat("Item")]: catalog("Item", {
      id: uuid(7604),
      physicalName: "item",
      kindLabel: "item",
      scope: "org",
      numbering: false,
      attributes: [col(7, "twin", "twin", twin)],
      tabularSections: [
        {
          id: uuid(7605),
          name: "lines",
          physicalName: "item_lines",
          attributes: [col(8, "twin", "twin", twin)],
        },
      ],
    }),
  })
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    const key = (n: string) =>
      `('00000000-0000-4000-8000-' || lpad(${n}::text, 12, '0'))`
    await query(
      url,
      `insert into app.organization (id, description) values ('${u(1)}', 'A');
       insert into app.folders (id, org_id) values ('${u(11)}', '${u(1)}');
       insert into app.items (id, folder_id, twin_id) select ${key("n")}::uuid, '${u(11)}', ${key("n")} from generate_series(1, 200000) n;
       insert into app.item_rows (id, item_id, twin_id) select ${key("n")}::uuid, ${key("n")}, ${key("n")} from generate_series(1, 200000) n;`
    )
    const artifact = fromFile(
      await planGroup(url, after, [
        moved(
          "items",
          { id: "id", description: "'x'", org_id: "f.org_id", twin: "twin_id" },
          {
            joins: [
              {
                alias: "f",
                schema: "app",
                table: "folders",
                on: [{ column: "id", expression: "items.folder_id" }],
              },
            ],
          }
        ),
        moved("item_rows", { id: "id", parent_id: "item_id", twin: "twin_id" }),
      ])
    )
    expect(
      artifact
        .groupRows!.checks.filter((c) => c.kind === "missingReference")
        .map((c) => [c.table.name, c.columns.join()])
    ).toEqual(
      expect.arrayContaining([
        ["items", "org_id,twin"],
        ["item_rows", "org_id,twin"],
      ])
    )
    await query(
      url,
      `alter database "${new URL(url).pathname.slice(1)}" set statement_timeout = '5s'`
    )
    const steps = artifact.steps.filter((s) => s.data === "compute")
    expect(
      await judge(
        url,
        artifact,
        steps.map((s) => s.sql)
      )
    ).toEqual([])
  })
}, 300_000)
