import { once } from "node:events"
import { connect, createServer, type AddressInfo, type Socket } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { query } from "../../__tests__/support/db"
import { createApplyDatabase } from "../../schema-engine"
import { COPY_SERVER_IMAGE } from "../image"
import { copyTarget, type TargetCopy } from "../snapshot"
import {
  containersOf,
  docker,
  labelled,
  removeCopies,
} from "./copy-container.support"

// DB-рівень: форми кластера, яких спільний стек не має й мати не може —
// `postgres` без прав суперкористувача, чужий власник `public`, роль плану, що
// читає людей. Тому ціль — власний контейнер файла

const PERSON = "00000000-0000-4000-8000-0000000000a1"
const ROW = "synthetic-row"
const PLAN_ROLE = "simetra_owner"

/** Ролі кластера: те саме членство дали два надавачі з різними ознаками. */
const CLUSTER = `
  create role ${PLAN_ROLE} login noinherit createdb bypassrls password 'pw';
  create role postgres nologin nosuperuser nobypassrls;
  create role boss;
  create role giver;
  create role team;
  create role worker;
  grant team to giver with admin true;
  grant team to worker with admin true, inherit false, set false granted by giver;
  grant team to worker with admin false, inherit true, set true;`

const PEOPLE = `
  create schema better_auth authorization ${PLAN_ROLE};
  create table better_auth."user" (id uuid primary key, email text);
  alter table better_auth."user" owner to ${PLAN_ROLE};
  insert into better_auth."user" values ('${PERSON}', 'hidden@example.test');`

const SHOP = `
  ${PEOPLE}
  create extension pg_trgm;
  alter schema public owner to boss;
  create extension postgres_fdw;
  grant usage on foreign data wrapper postgres_fdw to ${PLAN_ROLE};
  create schema shop authorization ${PLAN_ROLE};
  create schema archive authorization ${PLAN_ROLE};
  set role ${PLAN_ROLE};
  create table shop.orders (id int, note text) partition by range (id);
  create table shop.orders_new partition of shop.orders for values from (100) to (200);
  create table archive.orders_old partition of shop.orders for values from (0) to (100);
  insert into shop.orders values (1, '${ROW}'), (2, '${ROW}'), (101, '${ROW}');
  create table shop.owners (person uuid references better_auth."user");
  insert into shop.owners values ('${PERSON}');
  create materialized view shop.totals as select count(*)::int as n from shop.orders;
  create materialized view shop.emails as select email from better_auth."user";
  create server remote foreign data wrapper postgres_fdw options (host 'KEY-SERVER');
  create foreign table shop.remote_orders (id int options (column_name 'KEY-COLUMN'), note text default 'OPTIONS (1)')
    server remote options (table_name 'KEY-TABLE');
  create view shop.remote_ids as select id from shop.remote_orders;
  reset role;`

/** Справна ціль, якої наївний перелік ключів чи назв не відновив би. */
const KEYS = `
  ${PEOPLE}
  create schema shop authorization ${PLAN_ROLE};
  create schema legacy authorization ${PLAN_ROLE};
  set role ${PLAN_ROLE};
  create table legacy.countries (id int primary key) partition by range (id);
  create table legacy.countries_1 partition of legacy.countries for values from (0) to (100);
  insert into legacy.countries values (1);
  create table legacy.cities (id int primary key, country int references legacy.countries);
  insert into legacy.cities values (1, 1);
  create table legacy.planets (id int primary key);
  insert into legacy.planets values (1);
  create table legacy.zones (id int primary key, city int references legacy.cities,
    planet int constraint zones_planet references legacy.planets) partition by range (id);
  create table legacy.zones_1 partition of legacy.zones for values from (0) to (100);
  insert into legacy.zones values (1, 1, 1);
  create table shop.shops (city int references legacy.cities, zone int references legacy.zones);
  insert into shop.shops values (1, null), (null, 1);
  create table shop."back\\slash" (note text);
  insert into shop."back\\slash" values ('${ROW}');
  reset role;`

const { labels: ownLabels } = labelled()
let container: string
let port: number
const address = (user: string, database: string, at = port) =>
  `postgresql://${user}:pw@127.0.0.1:${at}/${database}`
const root = (database: string) => address("cluster_root", database)

const ports = {
  writer: createApplyDatabase({ readOnly: false }),
}
const copyOf = (
  target: string,
  o: { labels?: Record<string, string>; idleMs?: number } = {}
) =>
  copyTarget({
    target,
    scope: { schemas: ["shop"] },
    labels: labelled().labels,
    ...ports,
    ...o,
  })
const refusalOf = (copy: Promise<TargetCopy>) =>
  copy.then(
    async (made) => {
      await made.close()
      throw new Error("the copy was made")
    },
    (error: unknown) => {
      if (!(error instanceof Error) || !("diagnostic" in error)) throw error
      return error.diagnostic
    }
  )
const reading = (copy: TargetCopy) => {
  const admin = new URL(copy.url)
  admin.searchParams.set("options", " ")
  return <R extends Record<string, unknown>>(sql: string) =>
    query<R>(admin.toString(), sql)
}

beforeAll(async () => {
  container = (
    await docker(
      "run",
      "-d",
      "--rm",
      ...Object.entries(ownLabels).flatMap(([k, v]) => [
        "--label",
        `${k}=${v}`,
      ]),
      "-e",
      "POSTGRES_USER=cluster_root",
      "-e",
      "POSTGRES_PASSWORD=pw",
      "-p",
      "127.0.0.1::5432",
      COPY_SERVER_IMAGE
    )
  ).trim()
  port = Number((await docker("port", container, "5432")).trim().split(":")[1])
  const until = Date.now() + 60_000
  for (;;) {
    const up = await query(root("cluster_root"), "select 1").then(
      () => true,
      () => false
    )
    if (up) break
    if (Date.now() > until) throw new Error("the target did not start")
    await delay(200)
  }
  await query(root("cluster_root"), CLUSTER)
  await query(root("cluster_root"), "drop database postgres")
  for (const [name, sql] of [
    ["shop", SHOP],
    ["postgres", KEYS],
  ] as const) {
    await query(
      root("cluster_root"),
      `create database ${name} owner ${PLAN_ROLE} template template0 locale_provider icu icu_locale 'en-US'`
    )
    await query(root(name), sql)
  }
}, 120_000)

afterAll(removeCopies, 60_000)

describe("a copy of a cluster that is not like the temporary server", () => {
  let copy: TargetCopy
  let on: ReturnType<typeof reading>
  beforeAll(async () => {
    copy = await copyOf(address(PLAN_ROLE, "shop"))
    on = reading(copy)
  }, 60_000)
  afterAll(() => copy?.close())

  const same = async (sql: string) => {
    const wanted = await query(root("shop"), sql)
    expect(await on(sql)).toEqual(wanted)
    return wanted
  }

  it("gives the schema public the owner and the rights of the target", async () => {
    const rows = await same(
      `select pg_get_userbyid(nspowner) owner, has_schema_privilege('${PLAN_ROLE}', oid, 'create') may_create
         from pg_namespace where nspname = 'public'`
    )
    expect(rows).toEqual([{ owner: "boss", may_create: false }])
  })

  it("gives the role postgres only the attributes it has on the target", async () => {
    const rows = await same(
      "select rolsuper, rolbypassrls, rolcreaterole from pg_roles where rolname = 'postgres'"
    )
    expect(rows).toEqual([
      { rolsuper: false, rolbypassrls: false, rolcreaterole: false },
    ])
  })

  it("joins the grants of one membership by several grantors", async () => {
    const rows = await same(
      `select bool_or(admin_option) admin, bool_or(inherit_option) inherit, bool_or(set_option) set
         from pg_auth_members where member = 'worker'::regrole`
    )
    expect(rows).toEqual([{ admin: true, inherit: true, set: true }])
  })

  it("copies the rows of a partition that lies in another schema", async () => {
    const rows = await same(
      "select (select count(*)::int from shop.orders) orders, (select count(*)::int from archive.orders_old) old"
    )
    expect(rows).toEqual([{ orders: 3, old: 2 }])
  })

  it("keeps a person to the key when the role of the plan reads the whole table", async () => {
    expect(
      await query(
        address(PLAN_ROLE, "shop"),
        'select email from better_auth."user"'
      )
    ).toEqual([{ email: "hidden@example.test" }])
    expect(await on('select * from better_auth."user"')).toEqual([
      { id: PERSON, email: null },
    ])
  })

  it("fills the materialized views and names the one it could not", async () => {
    expect(await on("select n from shop.totals")).toEqual([{ n: 3 }])
    expect(copy.warnings).toMatchObject([
      {
        code: "apply.copy-view-not-refreshed",
        severity: "warning",
        params: { view: "shop.emails", sqlstate: "42501" },
      },
    ])
  })

  it("keeps foreign servers and tables without the values of their options", async () => {
    expect(
      await on(
        `select (select jsonb_agg(srvname::text || coalesce(srvoptions::text, '')) from pg_foreign_server) servers,
                (select jsonb_agg(ftrelid::regclass::text || coalesce(ftoptions::text, '')) from pg_foreign_table) tables,
                (select jsonb_agg(attfdwoptions) from pg_attribute where attfdwoptions is not null) columns,
                (select pg_get_expr(adbin, adrelid) from pg_attrdef where adrelid = 'shop.remote_orders'::regclass) value,
                to_regclass('shop.remote_ids') is not null as view`
      )
    ).toEqual([
      {
        servers: ["remote"],
        tables: ["shop.remote_orders"],
        columns: null,
        value: "'OPTIONS (1)'::text",
        view: true,
      },
    ])
  })
})

it("copies a database named postgres with keys on partitioned tables and a backslash in a name", async () => {
  const copy = await copyOf(address(PLAN_ROLE, "postgres"))
  try {
    const on = reading(copy)
    expect(
      await on(
        `select (select count(*)::int from shop.shops) shops, (select count(*)::int from shop."back\\slash") named,
                (select count(*)::int from legacy.zones) zones, (select count(*)::int from legacy.countries) countries`
      )
    ).toEqual([{ shops: 2, named: 1, zones: 1, countries: 0 }])
    expect(
      await on(
        `select conrelid::regclass::text as from, confrelid::regclass::text as to, convalidated from pg_constraint
          where contype = 'f' and conparentid = 0 order by 1, 2`
      )
    ).toEqual([
      { from: "legacy.cities", to: "legacy.countries", convalidated: false },
      { from: "legacy.zones", to: "legacy.cities", convalidated: true },
      { from: "shop.shops", to: "legacy.cities", convalidated: true },
      { from: "shop.shops", to: "legacy.zones", convalidated: true },
    ])
    // Postgres не вміє `NOT VALID` для партиціонованої таблиці
    expect(copy.warnings).toMatchObject([
      {
        code: "apply.copy-key-omitted",
        params: { key: "zones_planet", table: "legacy.zones" },
      },
    ])
  } finally {
    await copy.close()
  }
}, 60_000)

/** Порт до цілі, що завмирає весь, щойно у відповіді з'явився `text`. */
async function freezingPort(text: string) {
  const sockets = new Set<Socket>()
  let frozen = false
  const server = createServer((client) => {
    const upstream = connect(port, "127.0.0.1")
    for (const socket of [client, upstream]) {
      sockets.add(socket)
      socket.on("error", () => undefined)
    }
    client.on("data", (chunk: Buffer) => frozen || upstream.write(chunk))
    upstream.on("data", (chunk: Buffer) => {
      frozen ||= chunk.includes(text)
      if (!frozen) client.write(chunk)
    })
    client.once("close", () => upstream.destroy())
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  return {
    at: (server.address() as AddressInfo).port,
    frozen: () => frozen,
    close() {
      server.close()
      for (const socket of sockets) socket.destroy()
    },
  }
}

it.each([
  ["the rows", ROW, "copy the rows"],
  ["the catalog", "snapshot", "read the catalog"],
])(
  "ends with no server left when the whole target goes silent at %s",
  async (_, text, step) => {
    const gate = await freezingPort(text)
    const { attempt, labels } = labelled()
    try {
      const outcome = await Promise.race([
        refusalOf(
          copyOf(address(PLAN_ROLE, "shop", gate.at), { labels, idleMs: 1000 })
        ),
        delay(20_000, "still waiting"),
      ])
      expect(gate.frozen()).toBe(true)
      expect(outcome).toMatchObject({
        code: "apply.copy-snapshot-failed",
        params: { step, seconds: 1 },
      })
      expect(await containersOf(attempt)).toEqual([])
    } finally {
      gate.close()
    }
  },
  120_000
)

it("names a foreign table whose wrapper does not do without its options", async () => {
  await query(
    root("shop"),
    `create extension file_fdw;
     create server files foreign data wrapper file_fdw;
     create foreign table shop.price_list (line text) server files options (filename '/KEY-FILE');
     alter foreign table shop.price_list owner to ${PLAN_ROLE};`
  )
  const { attempt, labels } = labelled()
  const refusal = await refusalOf(
    copyOf(address(PLAN_ROLE, "shop"), { labels })
  )
  expect(refusal).toMatchObject({
    code: "apply.copy-foreign-options",
    params: { object: "shop.price_list" },
  })
  expect(JSON.stringify(refusal)).not.toContain("KEY-")
  expect(await containersOf(attempt)).toEqual([])
}, 60_000)
