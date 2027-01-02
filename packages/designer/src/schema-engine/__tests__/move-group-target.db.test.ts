import { expect, it } from "vitest"
import { catalog, customTable, uuid } from "../../../../simetra/test/support"
import { asSuperuser, query } from "../../__tests__/support/db"
import {
  ANON,
  compiled,
  EMPTY,
  errors,
  establish,
  inTarget,
  OWNER,
  params,
  planned,
  readerWithoutPlpgsqlCheck,
  settle,
  useBuildPlanRoles,
} from "./build-plan.support"
import {
  cat,
  col,
  ct,
  fromFile,
  idCol,
  moved,
  pass,
  permissionsOf,
  planGroup,
  u,
} from "./move-group.support"

/**
 * Що перехід групи питає в живої цілі до першого кроку (спека промоції §5,
 * §7.2). Рівень DB: дрейф, нащадки, права й розширення знає лише Postgres.
 */
useBuildPlanRoles()

const table = (n: number, name: string, physicalName: string, key = true) =>
  customTable(name, {
    id: uuid(n),
    physicalName,
    kindLabel: name.toLowerCase(),
    columns: [
      idCol(n * 10),
      col(n * 10 + 1, "title", "title", { type: "Text" }),
    ],
    ...(key
      ? { primaryKey: { name: `${physicalName}_pkey`, columns: ["id"] } }
      : {}),
  })
const kind = (n: number, name: string, physicalName: string) =>
  catalog(name, {
    id: uuid(n),
    physicalName,
    kindLabel: name.toLowerCase(),
    numbering: false,
    descriptionLength: 100,
  })

it("refuses a target the move cannot stand on, and only that", async () => {
  const others = {
    [ct("Plain")]: table(7502, "Plain", "plains", false),
    [ct("Tree")]: table(7503, "Tree", "trees"),
  }
  const before = await compiled({
    ...others,
    [ct("Good")]: table(7501, "Good", "goods"),
  })
  const after = await compiled({
    ...others,
    [cat("Good")]: kind(7501, "Good", "good"),
  })
  const every = await compiled({
    [cat("Good")]: kind(7501, "Good", "good"),
    [cat("Plain")]: kind(7502, "Plain", "plain"),
    [cat("Tree")]: kind(7503, "Tree", "tree"),
  })
  const values = { id: "id", description: "title" }
  const good = [moved("goods", values)]
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)

    // Об'єкт, якого група не називає, лишається на старому правилі: без запису
    // план не знищує його таблиці
    expect(errors(await planGroup(url, every, good))).toEqual([
      "plan.promotion-multiple",
      "plan.promotion-record-missing",
      "plan.promotion-record-missing",
    ])

    await query(url, "create table app.tree_child () inherits (app.trees)")
    await settle(url)
    const unsupported = await planGroup(url, every, [
      ...good,
      moved("plains", values),
      moved("trees", values),
    ])
    expect(params(unsupported, "plan.promotion-unsupported")).toEqual([
      { reason: "primaryKey", table: "app.plains" },
      { reason: "descendants", table: "app.trees", children: "app.tree_child" },
    ])
    expect(
      unsupported.diagnostics.map((d) => d.message).join(" ")
    ).not.toContain("undefined")

    // Ключ з-поза межі плану стоїть на унікальності, яку перехід знімає: чужої
    // таблиці платформа не міняє
    await query(
      url,
      `create schema crm;
       alter table app.goods add constraint goods_title_key unique (title);
       create table crm.orders (good text constraint k_order references app.goods (title))`
    )
    await settle(url)
    const blocked = await planGroup(url, after, good)
    expect(params(blocked, "plan.promotion-unsupported")).toEqual([
      {
        reason: "outsideKey",
        table: "crm.orders",
        key: "k_order",
        references: "app.goods",
        columns: "title",
        held: "unique",
        sql: "ALTER TABLE crm.orders DROP CONSTRAINT k_order;",
      },
    ])
    expect(errors(blocked)).toEqual(["plan.promotion-unsupported"])
    // Вихід із поради: готовий SQL — і план будується
    await query(url, "ALTER TABLE crm.orders DROP CONSTRAINT k_order;")
    expect(
      permissionsOf(fromFile(await planGroup(url, after, good)))
    ).toContain("remove:app.goods")
    await query(url, "alter table app.goods drop constraint goods_title_key")
    await settle(url)

    // Масив домену: домен відкладеної колонки перехід знімає, а з масиву — ні.
    // Базовий тип — крізь увесь ланцюжок; масив енаму переходові не заважає
    await query(
      url,
      `create domain app.short as varchar(9);
       create domain app.word as app.short;
       create type app.stage as enum ('a');
       alter table app.goods add words app.word[], add stages app.stage[];
       update app.goods set words = '{a,b}'`
    )
    await settle(url)
    const array = await planGroup(url, after, good)
    const [refused] = params(array, "plan.promotion-unsupported")
    expect(errors(array)).toEqual(["plan.promotion-unsupported"])
    expect(refused).toEqual({
      reason: "domainArray",
      table: "app.goods",
      column: "words",
      domain: "app.word",
      type: "character varying(9)[]",
      sql: "ALTER TABLE app.goods ALTER COLUMN words TYPE character varying(9)[];",
    })
    // SQL із поради виконується як є, і план будується
    await query(url, String(refused!.sql))
    await settle(url)
    expect(
      fromFile(await planGroup(url, after, good)).group!.tables[0]!.deferred
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: "words",
          type: "character varying(9)[]",
        }),
      ])
    )
    await query(
      url,
      `alter table app.goods drop column words, drop column stages;
       drop domain app.word; drop domain app.short; drop type app.stage`
    )
    await settle(url)

    // Доменна колонка, яку перехід відкладає: тип такої колонки Postgres не
    // міняє, доки її читає об'єкт, якого кроки 2 не знімають. Політика й
    // правило самої таблиці групи серед читачів не названі: їх вони знімають
    const readers = (column: string) =>
      `create view app.codes as select ${column} from app.goods;
       create materialized view app.codes_copy as select ${column} from app.goods;
       create function app.codes_count() returns bigint language sql
         begin atomic select count(${column}) from app.goods; end;
       create policy by_code on crm.orders using
         (exists (select from app.goods g where g.${column} = good));
       create publication codes for table app.goods (id, ${column});
       create rule "Watch" as on delete to crm.orders
         do also select g.${column} from app.goods g`
    const unread = `drop view app.codes; drop materialized view app.codes_copy;
       drop function app.codes_count(); drop policy by_code on crm.orders;
       drop publication codes; drop rule "Watch" on crm.orders`
    await query(
      url,
      `create domain app.code as varchar(9);
       alter table app.goods add code app.code, add plain varchar(9);
       create policy own on app.goods using (code is not null);
       create rule own_rule as on delete to app.goods do also select old.code;
       ${readers("code")}`
    )
    await settle(url)
    const read = await planGroup(url, after, good)
    expect(errors(read)).toEqual(Array(6).fill("plan.promotion-unsupported"))
    const reader = (object: string, sql: string) => ({
      reason: "domainReader",
      object,
      columns: "app.goods.code",
      sql,
    })
    expect(params(read, "plan.promotion-unsupported")).toEqual([
      reader("function app.codes_count()", "DROP FUNCTION app.codes_count();"),
      reader(
        "materialized view app.codes_copy",
        "DROP MATERIALIZED VIEW app.codes_copy;"
      ),
      reader(
        "policy by_code on crm.orders",
        "DROP POLICY by_code ON crm.orders;"
      ),
      reader(
        "publication codes",
        "ALTER PUBLICATION codes DROP TABLE app.goods;"
      ),
      reader('rule "Watch" on crm.orders', 'DROP RULE "Watch" ON crm.orders;'),
      reader("view app.codes", "DROP VIEW app.codes;"),
    ])
    // Ті самі об'єкти на колонці без домену планові не заважають
    await query(url, `${unread}; ${readers("plain")}`)
    await settle(url)
    expect(
      fromFile(await planGroup(url, after, good)).group!.tables[0]!.deferred
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ from: "plain" })])
    )
    await query(
      url,
      `${unread}; drop policy own on app.goods; drop rule own_rule on app.goods;
       alter table app.goods drop column code, drop column plain;
       drop domain app.code`
    )
    await settle(url)

    // Дрейф поза групою — звичайний дозвіл, дрейф її таблиці — відмова
    await query(url, "alter table app.plains add column extra text")
    const outside = planned(await planGroup(url, after, good))
    expect(outside.drift?.paths).toEqual(["tables.app.plains.columns.extra"])
    // Схема — поза групою: перший вид відкриває її ролям, і це питають як завжди.
    // Нові права самої таблиці групи пункту не дають
    expect(permissionsOf(outside)).toEqual([
      "drift",
      "access:schema:app",
      'ALTER TABLE "app"."plains" DROP COLUMN "extra"',
      'DROP TABLE "app"."tree_child"',
    ])
    await query(url, `grant insert on app.goods to ${ANON}`)
    const drifted = await planGroup(url, after, good)
    expect(errors(drifted)).toEqual(["plan.promotion-drift"])
    expect(params(drifted, "plan.promotion-drift")).toEqual([
      expect.objectContaining({
        objects: `units.grant:grant:table:app.goods:${ANON}:insert`,
        roles: ANON,
      }),
    ])
    await query(url, "alter table app.plains drop column extra")
    await settle(url)

    // Тіла функцій без розширення ніхто не перевірить
    expect(
      errors(await planGroup(url, after, good, readerWithoutPlpgsqlCheck))
    ).toEqual(["plan.plpgsql-check-unavailable"])

    const database = `"${new URL(url).pathname.slice(1)}"`
    const [owner] = await query<{ name: string }>(
      url,
      "select quote_ident(pg_get_userbyid(datdba)) as name from pg_database where datname = current_database()"
    )
    const root = asSuperuser(url)
    await query(
      root,
      `revoke temporary on database ${database} from public, ${owner!.name}`
    )
    expect(errors(await planGroup(url, after, good))).toEqual([
      "plan.temp-privilege",
    ])
    await query(root, `grant temporary on database ${database} to public`)
    await query(
      root,
      `alter database ${database} set session_replication_role = 'replica'`
    )
    expect(errors(await planGroup(url, after, good))).toEqual([
      "plan.replication-role",
    ])
    await query(
      root,
      `alter database ${database} reset session_replication_role`
    )

    // Чужий власник таблиці групи — у старій назві: інакше таблиця випала б із
    // порівняння
    await query(root, `alter table app.goods owner to ${OWNER}`)
    await settle(url)
    const foreign = await planGroup(url, after, good)
    expect(errors(foreign)).toEqual(["plan.owner-mismatch"])
    expect(JSON.stringify(params(foreign, "plan.owner-mismatch"))).toContain(
      `relation app.goods (owner ${OWNER}`
    )
  })
}, 300_000)

it("leaves the rows of the group to the row check", async () => {
  const before = await compiled({
    [ct("Good")]: customTable("Good", {
      id: uuid(7511),
      physicalName: "goods",
      kindLabel: "good",
      columns: [idCol(7520), col(7521, "tag", "tag", { type: "Integer" })],
      primaryKey: { name: "goods_pkey", columns: ["id"] },
    }),
    [ct("Rate")]: customTable("Rate", {
      id: uuid(7512),
      physicalName: "rates",
      kindLabel: "rate",
      columns: [
        idCol(7530),
        col(7531, "area", "area", { type: "Integer", notNull: true }),
        col(7532, "zone", "zone", { type: "Text" }),
      ],
      primaryKey: { name: "rates_pkey", columns: ["id"] },
    }),
  })
  const after = await compiled({
    [cat("Good")]: catalog("Good", {
      id: uuid(7511),
      physicalName: "good",
      kindLabel: "good",
      numbering: false,
      attributes: [
        col(7521, "mark", "mark", { type: "Integer", required: true }),
      ],
    }),
    "information-registers/Rate/Rate.meta.json": {
      id: uuid(7512),
      kind: "InformationRegister",
      name: "Rate",
      physicalName: "rate",
      kindLabel: "rate",
      dimensions: [col(7531, "zone", "zone", { type: "Integer" })],
      resources: [],
    },
  })
  const goods = moved("goods", { id: "id", mark: "tag" })
  const rates = moved("rates", { zone: "area" })
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    await query(
      url,
      `insert into app.goods values ('${u(1)}', 1), ('${u(2)}', null);
       insert into app.rates values ('${u(3)}', 5, 'a'), ('${u(4)}', 5, 'b')`
    )
    // Порожнє й збіг ключа план не спиняють: їх називає звірка рядків, а сторожі
    // двигуна лишаються
    const artifact = fromFile(await planGroup(url, after, [goods, rates]))
    const at = (name: string) => ({ schema: "app", name })
    expect(
      artifact.steps.flatMap((s) => [
        ...(s.notNull ?? []).map((c) => c.column),
        ...(s.registers ?? []).map((c) => c.count),
      ])
    ).toEqual(expect.arrayContaining(["mark", "duplicates"]))
    expect(artifact.groupRows!.checks).toEqual([
      expect.objectContaining({
        kind: "empty",
        table: at("goods"),
        columns: ["mark"],
      }),
      expect.objectContaining({
        kind: "duplicate",
        table: at("rates"),
        columns: ["zone"],
      }),
    ])
    await query(
      url,
      "update app.goods set tag = 2; update app.rates set area = 6 where zone = 'b'"
    )
    await pass(url, after, [goods, rates], {
      allow: ["access:schema:app", "remove:app.rates"],
    })
    expect(
      await query(
        url,
        "select r.zone, r.simetra_old_zone as old from app.rate r order by 1"
      )
    ).toEqual([
      { zone: 5, old: "a" },
      { zone: 6, old: "b" },
    ])
  })
}, 300_000)
