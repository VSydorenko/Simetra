import { describe, expect, it } from "vitest"
import {
  compareFingerprints,
  readFingerprint,
  type FingerprintSection,
} from "simetra/schema"
import { createApplyDatabase } from ".."
import { asSuperuser, query } from "../../__tests__/support/db"
import {
  changedBy,
  defaultPrivilegesSection,
  ANON,
  FIXTURE,
  inTarget,
  OWNER,
  read,
  ROLE,
  scope,
  useFingerprintRole,
  USER,
} from "./fingerprint.support"

/**
 * SQL-відбиток каталогу. Спільна підготовка — `fingerprint.support.ts`.
 */

useFingerprintRole()

describe("readFingerprint", () => {
  it("is stable", async () => {
    await inTarget(FIXTURE, async (url) => {
      expect(await read(url)).toEqual(await read(url))
    })
  })

  it("leaves search_path intact", async () => {
    await inTarget(FIXTURE, async (url) => {
      const [before, after] = await createApplyDatabase({
        readOnly: true,
      }).transaction({ url }, "rollback", async (tx) => {
        const path = async (): Promise<unknown> =>
          (
            await tx.query<{ p: string }>(
              "select current_setting('search_path') as p"
            )
          )[0]?.p
        const first = await path()
        await readFingerprint(tx, scope)
        return [first, await path()]
      })
      expect(after).toBe(before)
      expect(after).not.toBe("pg_catalog")
    })
  })

  // Четвертий елемент — підготовка поверх FIXTURE до першого читання
  it.each<[string, string, FingerprintSection, string?]>([
    ["comment on table", "comment on table app.t is 'x'", "comments"],
    [
      "comment on rule",
      "comment on rule fr on app.t is 'x'",
      "comments",
      "create rule fr as on update to app.t do also nothing",
    ],
    [
      "comment on extension",
      "comment on extension citext is 'x'",
      "comments",
      "create extension citext with schema app",
    ],
    [
      "attach partition",
      "alter table app.pt attach partition app.pt1 for values from (0) to (10)",
      "relations",
      "create table app.pt (k int) partition by range (k); create table app.pt1 (k int);",
    ],
    [
      "detach partition",
      "alter table app.pt detach partition app.pt1",
      "relations",
      "create table app.pt (k int) partition by range (k); create table app.pt1 partition of app.pt for values from (0) to (10);",
    ],
    [
      "inherit",
      "alter table app.kid inherit app.base",
      "relations",
      "create table app.base (id int); create table app.kid (id int);",
    ],
    [
      "no inherit",
      "alter table app.kid no inherit app.base",
      "relations",
      "create table app.base (id int); create table app.kid () inherits (app.base);",
    ],
    [
      "sequence cache",
      "alter sequence app.sq cache 5",
      "sequences",
      "create sequence app.sq",
    ],
    [
      "sequence owned by",
      "alter sequence app.sq owned by app.t.id",
      "sequences",
      "create sequence app.sq",
    ],
    [
      "enable row level security",
      "alter table app.t enable row level security",
      "relations",
    ],
    [
      "force row level security",
      "alter table app.t force row level security",
      "relations",
    ],
    ["grant to anon", `grant select on app.t to ${ANON}`, "acl"],
    [
      "create policy",
      `create policy p2 on app.t for insert to ${USER} with check (true)`,
      "policies",
    ],
    [
      "function body",
      "create or replace function app.f() returns int language sql as $$ select 2 $$",
      "functions",
    ],
    [
      "security definer",
      "alter function app.f() security definer",
      "functions",
    ],
    [
      "function search_path",
      "alter function app.f() set search_path = ''",
      "functions",
    ],
    ["owner", `alter table app.t owner to ${ROLE}`, "owner"],
    ["add column", "alter table app.t add column extra int", "columns"],
    ["enum value", "alter type app.mood add value 'b'", "types"],
    [
      "default privileges",
      `alter default privileges in schema app grant select on tables to ${ANON}`,
      "defaultPrivileges",
    ],
  ])("section per mutation: %s", async (_name, sql, section, setup) => {
    await inTarget(FIXTURE, async (url) => {
      if (setup !== undefined) await query(url, setup)
      expect(await changedBy(url, () => query(url, sql))).toEqual([section])
    })
  })

  // Той самий перелік об'єктів живить правило розширення прав (платформна
  // спека §6.6): вид, що випав із нього, мовчки лишив би гейт без свого пункту.
  // Партиціоновану й зовнішню таблицю, складений тип і діапазон метадані не
  // оголошують, тож план їх не створює, і права на кожен такий вид тримає цей
  // випадок. Заміна живого такого об'єкта планом досяжна:
  // `rights-widening.db.test.ts`
  it("sees a grant on every kind of object and column", async () => {
    await inTarget(FIXTURE, async (url) => {
      await query(
        url,
        `create table app.pt (k int) partition by range (k);
         create view app.v as select 1 as x;
         create materialized view app.mv as select 1 as y;
         create sequence app.sq;
         create type app.pair as (a int);
         create type app.span as range (subtype = int4);
         create domain app.pos as int;
         create procedure app.pr() language sql as $$ select 1 $$;
         create aggregate app.ag(int) (sfunc = int4pl, stype = int);`
      )
      // Обгортку даних створює лише суперкористувач; вона живе в цій базі
      await query(
        asSuperuser(url),
        `create foreign data wrapper app_fdw;
         create server app_srv foreign data wrapper app_fdw;
         create foreign table app.ft (z int) server app_srv;
         alter foreign table app.ft owner to ${OWNER};`
      )
      const grants = [
        "usage on schema app",
        "insert on app.t",
        "insert on app.pt",
        "insert on app.v",
        "insert on app.mv",
        "insert on app.ft",
        "usage on sequence app.sq",
        "select (name) on app.t",
        "select (k) on app.pt",
        "select (x) on app.v",
        "select (y) on app.mv",
        "select (z) on app.ft",
        "select (last_value) on app.sq",
        "execute on function app.f()",
        "execute on procedure app.pr()",
        "execute on function app.ag(int)",
        "usage on type app.mood",
        "usage on type app.pair",
        "usage on type app.span",
        "usage on domain app.pos",
      ]
      const seen: [string, string[]][] = []
      for (const grant of grants)
        seen.push([
          grant,
          await changedBy(url, () => query(url, `grant ${grant} to ${ANON}`)),
        ])
      expect(seen).toEqual(grants.map((grant) => [grant, ["acl"]]))
    })
  })

  describe("default privileges", () => {
    const section = defaultPrivilegesSection

    it("ignores a schema default privilege equal to the built-in default", async () => {
      // Двигун пише лише відхилення від `acldefault`, тож запис «роль собі
      // ALL» він не бачить, а відбиток без нормалізації бачив би
      expect(
        await section(
          `alter default privileges for role ${OWNER} in schema app grant all on tables to ${OWNER}`
        )
      ).toBe(await section("select 1"))
    })

    it("keeps a real schema default privilege", async () => {
      expect(
        await section(
          `alter default privileges for role ${OWNER} in schema app grant select on tables to ${ANON}`
        )
      ).not.toBe(await section("select 1"))
    })

    it("keeps a schema default privilege to its own role with grant option", async () => {
      // `WITH GRANT OPTION` — відхилення від `acldefault`, хоч роль і та сама
      expect(
        await section(
          `alter default privileges for role ${OWNER} in schema app grant all on tables to ${OWNER} with grant option`
        )
      ).not.toBe(await section("select 1"))
    })

    it("ignores a PUBLIC default privilege equal to the built-in default", async () => {
      // `EXECUTE` для `PUBLIC` на функціях — вбудований типовий стан
      expect(
        await section(
          `alter default privileges for role ${OWNER} in schema app grant execute on functions to public`
        )
      ).toBe(await section("select 1"))
    })
  })

  it("sees an invalid index", async () => {
    await inTarget(FIXTURE, async (url) => {
      await query(
        url,
        "create table app.d (v int); insert into app.d values (1)"
      )
      await query(url, "create unique index d_v on app.d (v)")
      // Збій `CONCURRENTLY` на дублікатах лишає індекс із тим самим
      // визначенням, але недійсним; `CONCURRENTLY` не йде в транзакції,
      // тож окремими операторами повз порт
      const changed = await changedBy(url, async () => {
        await query(url, "drop index app.d_v")
        await query(url, "insert into app.d values (1)")
        const error = await query(
          url,
          "create unique index concurrently d_v on app.d (v)"
        ).catch((e: unknown) => e)
        expect((error as { code?: string }).code).toBe("23505")
      })
      expect(changed).toEqual(["indexes"])
    })
  })

  it("reads defaults independently of the creating session's search_path", async () => {
    const body = (fn: string): string => `
      create function app.one() returns int language sql as $$ select 1 $$;
      create domain app.dd as int default ${fn};
      create table app.dt (x int default ${fn});
    `
    const bare = await inTarget(
      `set search_path = app, public; ${body("one()")} reset search_path;`,
      read
    )
    const qualified = await inTarget(body("app.one()"), read)
    expect(compareFingerprints(bare, qualified, { owner: true })).toEqual({
      comparable: true,
      differing: [],
    })
  })

  it("sees aggregates", async () => {
    await inTarget(FIXTURE, async (url) => {
      const created = await changedBy(url, () =>
        query(url, "create aggregate app.s(int) (sfunc = int4pl, stype = int)")
      )
      // Новий об'єкт має власника й типовий ACL (`acldefault`): `EXECUTE`
      // для власника й `public`
      expect(created).toEqual(["functions", "acl", "owner", "inventory"])
      expect(
        await changedBy(url, () =>
          query(
            url,
            "create or replace aggregate app.s(int) (sfunc = int4pl, stype = int, initcond = '1')"
          )
        )
      ).toEqual(["functions"])
    })
  })

  it.each<[string, string, "owner" | "superuser"]>([
    ["composite type", "create type app.c as (x int)", "owner"],
    ["range type", "create type app.r as range (subtype = int4)", "owner"],
    [
      "operator",
      "create operator app.=== (leftarg = int, rightarg = int, function = int4eq)",
      "owner",
    ],
    [
      "operator class",
      "create operator class app.oc for type int using btree as operator 1 <, function 1 btint4cmp(int, int)",
      "superuser",
    ],
    [
      "operator family",
      "create operator family app.of using btree",
      "superuser",
    ],
    ["collation", 'create collation app.co from "C"', "owner"],
    [
      "text search configuration",
      "create text search configuration app.tc (copy = simple)",
      "owner",
    ],
    [
      "text search dictionary",
      "create text search dictionary app.td (template = simple)",
      "owner",
    ],
    ["statistics", "create statistics app.st on id, name from app.t", "owner"],
    ["rule", "create rule r as on insert to app.t do instead nothing", "owner"],
  ])("inventory per class: %s", async (_name, sql, as) => {
    await inTarget(FIXTURE, async (url) => {
      const by = as === "superuser" ? asSuperuser(url) : url
      expect(await changedBy(url, () => query(by, sql))).toContain("inventory")
    })
  })

  it("owner-independent across databases", async () => {
    await inTarget(FIXTURE, async (a) => {
      const owned = await inTarget(
        `${FIXTURE}\nalter table app.t owner to ${ROLE};`,
        read
      )
      const own = await read(a)
      expect(compareFingerprints(own, owned, { owner: false })).toEqual({
        comparable: true,
        differing: [],
      })
      expect(compareFingerprints(own, owned, { owner: true })).toEqual({
        comparable: true,
        differing: ["owner"],
      })
    })
  })

  it("ignores column order", async () => {
    const ab = await inTarget("create table app.x (a int, b text);", read)
    const ba = await inTarget("create table app.x (b text, a int);", read)
    expect(ab.sections.columns).toBe(ba.sections.columns)
  })
})
