import {
  BACKFILL_SETTINGS,
  DATA_SETTINGS,
  withLocalSettings,
  type ApplyTransaction,
  type GroupRows,
  type PlanArtifact,
  type RowCheck,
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
const codesOf = { numerator: { kind: "Numerator", name: "Codes" } }
const common = {
  "project.meta.json": {
    ...scopedProject(),
    defaultSchema: "app",
    scopeKinds: scopedProject().scopeKinds.slice(0, 1),
  },
  "numerators/Codes/Codes.meta.json": numerator("Codes", {
    id: uuid(7600),
    numberType: "String",
    numberLength: 3,
    numberPeriodicity: "None",
  }),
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
const group = [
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
insert into app.logs (id, item_id) values ('${u(71)}', '${u(20)}'), ('${u(72)}', '${u(96)}');
insert into app.rates (id, zone, at) values
  ('${u(61)}', 1, '2026-01-01T00:00:00Z'), ('${u(62)}', 1, '2026-01-01T00:00:00Z'), ('${u(63)}', 2, '2026-01-15T00:00:00Z');`

const findingsOf = async (
  tx: ApplyTransaction,
  rows: GroupRows,
  pick: (c: RowCheck) => string | null
): Promise<unknown[]> => {
  const out: unknown[] = []
  for (const c of rows.checks) {
    const sql = pick(c)
    if (sql === null) continue
    const found = await withLocalSettings(
      tx,
      c.data === "compute" ? DATA_SETTINGS : BACKFILL_SETTINGS,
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
const sorted = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort()

/** Звірка на базі, яку вона не міняє. */
const judge = (
  url: string,
  artifact: PlanArtifact,
  compute: readonly string[],
  pick: (c: RowCheck) => string | null = (c) => c.sql
) =>
  writer.transaction({ url }, "rollback", async (tx) => {
    for (const sql of compute)
      await withLocalSettings(tx, DATA_SETTINGS, () => tx.query(sql))
    return sorted(await findingsOf(tx, artifact.groupRows!, pick))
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
      // Власний тип виразу — текст, а `5` став `5.00`
      ["loss", "items", "price", 21, { price: "5" }],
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
    expect(await judge(url, artifact, [], (c) => c.rest)).toEqual(judged)
  })
}, 300_000)
