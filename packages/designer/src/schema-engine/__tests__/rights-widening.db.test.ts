import { describe, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  canonicalSnapshot,
  type CompiledModel,
} from "simetra/compiler"
import { executePlan, type PlanArtifact } from "simetra/schema"
import { attribute, uuid } from "../../../../simetra/test/support"
import { query } from "../../__tests__/support/db"
import {
  ANON,
  compiled,
  EMPTY,
  establish,
  inTarget,
  NOTES,
  notes,
  party,
  PARTY,
  plan,
  planned,
  USER,
  useBuildPlanRoles,
  writer,
} from "./build-plan.support"

/**
 * Розширення прав — пункт дозволу (платформна спека §6.6). Матрицю правила
 * тримає `rights-widening.test.ts`; база потрібна там, де права дає сам
 * Postgres: типове право нової функції, ACL перествореної, порожній ACL.
 */

useBuildPlanRoles()

const fn = (signature: string, returns = "integer") =>
  `CREATE FUNCTION ${signature} RETURNS ${returns} LANGUAGE sql STABLE SET search_path = '' AS $fn$ SELECT NULL::${returns} $fn$;`
/** Без цього функція відкрита `PUBLIC`: так її створює Postgres. */
const close = (signature: string) =>
  `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`
const open = (signature: string, role: string) =>
  `GRANT EXECUTE ON FUNCTION ${signature} TO ${role};`

/**
 * Нотатки під RLS з політикою автора, відкритою ролі запиту: без RLS таблицю з
 * грантом компілятор відмовляє. Політика стоїть до й після, тож розширює право
 * лише грант.
 */
const NOTES_UNDER_RLS = {
  [NOTES]: { ...notes({ type: "Text" }), rowLevelSecurity: "enabled" },
  "sql/app/notes.sql": `CREATE POLICY notes_open ON app.notes AS PERMISSIVE FOR ALL TO ${USER} USING (true) WITH CHECK (true);\n`,
}

const model = (sql: readonly string[]): Promise<CompiledModel> =>
  compiled({
    ...NOTES_UNDER_RLS,
    "sql/app/rights.sql": sql.join("\n"),
  })

const apply = (
  url: string,
  artifact: PlanArtifact,
  after: CompiledModel,
  allow: string[]
) =>
  executePlan(writer, { url }, artifact, {
    mode: "apply",
    planHash: artifact.planHash,
    allow,
    snapshot: canonicalSnapshot(after),
    runtimeCatalog: buildRuntimeCatalog(after),
  })

const can = async (url: string, role: string, signature: string) =>
  (
    await query<{ can: boolean }>(
      url,
      "select has_function_privilege($1, $2, 'EXECUTE') as can",
      [role, signature]
    )
  )[0]!.can

describe.concurrent("widened rights", () => {
  it("asks for every wider right of an existing object and for nothing else", async () => {
    const before = await model([
      fn("app.f(p integer)"),
      close("app.f(integer)"),
      fn("app.g(p integer)"),
      close("app.g(integer)"),
      fn("app.covered(p integer)"),
      fn("app.narrowed(p integer)"),
      "CREATE DOMAIN app.hue AS text;",
      "REVOKE ALL ON DOMAIN app.hue FROM PUBLIC;",
    ])
    const after = await model([
      // Право повернулося `PUBLIC` без жодного `GRANT` у метаданих
      fn("app.f(p integer)"),
      // Інший тип результату — двигун перестворює функцію
      fn("app.g(p integer)", "text"),
      fn("app.covered(p integer)"),
      close("app.covered(integer)"),
      open("app.covered(integer)", USER),
      fn("app.narrowed(p integer)"),
      close("app.narrowed(integer)"),
      // Нова функція з викликачем
      fn("app.fresh(p integer)"),
      open("app.fresh(integer)", USER),
      "CREATE DOMAIN app.hue AS text;",
      `GRANT SELECT ON TABLE app.notes TO ${USER};`,
      `GRANT USAGE ON SCHEMA app TO ${USER};`,
    ])
    await inTarget(EMPTY, async (url) => {
      await establish(url, before)
      expect(await can(url, ANON, "app.f(integer)")).toBe(false)
      const artifact = planned(await plan(url, after))
      expect(artifact.drift).toBeNull()
      expect(
        artifact.steps.filter((s) =>
          /^GRANT .* ON FUNCTION "?app"?\."?g"?/i.test(s.sql)
        )
      ).toEqual([])
      expect(artifact.permissionItems).toEqual([
        {
          token: "access:app.notes",
          summary: [`grants SELECT on relation app.notes to ${USER}`],
        },
        {
          token: "access:function:app.f",
          summary: ["grants EXECUTE on function app.f(integer) to public"],
        },
        {
          token: "access:function:app.g",
          summary: ["grants EXECUTE on function app.g(integer) to public"],
        },
        {
          token: "access:schema:app",
          summary: [`grants USAGE on schema app to ${USER}`],
        },
        {
          token: "access:type:app.hue",
          summary: ["grants USAGE on type app.hue to public"],
        },
      ])
      const allow = [
        "access:app.notes",
        "access:function:app.f",
        "access:function:app.g",
        "access:schema:app",
        "access:type:app.hue",
      ]
      expect(artifact.requiredPermissions).toEqual(allow)

      const without = allow.filter((t) => t !== "access:function:app.f")
      // Поле показу дозволу не відкриває: пункти рахує раннер
      const refused = await apply(
        url,
        { ...artifact, requiredPermissions: without },
        after,
        without
      )
      expect(refused.status).toBe("refused")
      expect(refused.diagnostics.map((d) => [d.code, d.params])).toEqual([
        [
          "apply.permission-required",
          {
            items: "access:function:app.f",
            access: "grants EXECUTE on function app.f(integer) to public",
            allow: "access:function:app.f",
          },
        ],
      ])
      expect(await can(url, ANON, "app.f(integer)")).toBe(false)

      const done = await apply(url, artifact, after, allow)
      expect(done.diagnostics).toEqual([])
      expect(done.status).toBe("committed")
      expect(await can(url, ANON, "app.f(integer)")).toBe(true)
      expect(await can(url, ANON, "app.g(integer)")).toBe(true)
    })
  })

  it("asks for a wider right on an existing object of every kind a plan can hold", async () => {
    const objects = [
      "CREATE VIEW app.v AS SELECT 1 AS x;",
      "CREATE MATERIALIZED VIEW app.mv AS SELECT 1 AS y;",
      "CREATE SEQUENCE app.sq;",
      "CREATE DOMAIN app.dom AS text;",
      "CREATE PROCEDURE app.pr(p integer) LANGUAGE sql SET search_path = '' AS $fn$ SELECT p $fn$;",
      "CREATE AGGREGATE app.ag(integer) (sfunc = pg_catalog.int4pl, stype = integer);",
      fn("app.f(p integer)"),
    ]
    const hue = {
      id: uuid(9302),
      kind: "PgEnum",
      name: "Hue",
      physicalName: "hue",
      values: ["red"],
    }
    const of = (rights: readonly string[]) =>
      compiled({
        ...NOTES_UNDER_RLS,
        "pg-enums/Hue/Hue.meta.json": hue,
        "sql/app/rights.sql": [...objects, ...rights].join("\n"),
      })
    const before = await of([
      "REVOKE ALL ON DOMAIN app.dom FROM PUBLIC;",
      "REVOKE ALL ON TYPE app.hue FROM PUBLIC;",
      "REVOKE ALL ON PROCEDURE app.pr(integer) FROM PUBLIC;",
      close("app.ag(integer)"),
      close("app.f(integer)"),
    ])
    // Функції, процедура, агрегат, домен і енам відкриваються `PUBLIC` самі
    const after = await of([
      `GRANT INSERT, SELECT (note) ON app.notes TO ${USER};`,
      `GRANT INSERT, SELECT (x) ON app.v TO ${USER};`,
      `GRANT INSERT, SELECT (y) ON app.mv TO ${USER};`,
      `GRANT USAGE ON SEQUENCE app.sq TO ${USER};`,
      `GRANT USAGE ON SCHEMA app TO ${USER};`,
    ])
    const lines: Record<string, string[]> = {
      "access:app.mv": [
        `grants INSERT on relation app.mv to ${USER}`,
        `grants SELECT on column app.mv.y to ${USER}`,
      ],
      "access:app.notes": [
        `grants INSERT on relation app.notes to ${USER}`,
        `grants SELECT on column app.notes.note to ${USER}`,
      ],
      "access:app.sq": [`grants USAGE on relation app.sq to ${USER}`],
      "access:app.v": [
        `grants INSERT on relation app.v to ${USER}`,
        `grants SELECT on column app.v.x to ${USER}`,
      ],
      "access:function:app.ag": [
        "grants EXECUTE on function app.ag(integer) to public",
      ],
      "access:function:app.f": [
        "grants EXECUTE on function app.f(integer) to public",
      ],
      "access:function:app.pr": [
        "grants EXECUTE on function app.pr(integer) to public",
      ],
      "access:schema:app": [`grants USAGE on schema app to ${USER}`],
      "access:type:app.dom": ["grants USAGE on type app.dom to public"],
      "access:type:app.hue": ["grants USAGE on type app.hue to public"],
    }
    await inTarget(EMPTY, async (url) => {
      await establish(url, before)
      const artifact = planned(await plan(url, after))
      expect(
        Object.fromEntries(
          artifact.permissionItems.map((i) => [i.token, i.summary])
        )
      ).toEqual(lines)
      const refused = await apply(url, artifact, after, [])
      expect(refused.status).toBe("refused")
      expect(refused.diagnostics.map((d) => d.params.items)).toEqual([
        Object.keys(lines).join(", "),
      ])
    })
  })

  // Метадані партиціоновану таблицю й складений тип не оголошують, але жива
  // база їх має, і план замінює їх поданням та переліком. Наявність судить
  // «відношення» чи «тип», а не точний вид: заміна не новий об'єкт
  it("asks for a wider right of an object that replaces one of another exact kind", async () => {
    const same = await compiled({
      [NOTES]: notes({ type: "Text" }),
      "pg-enums/Hue/Hue.meta.json": {
        id: uuid(9303),
        kind: "PgEnum",
        name: "Hue",
        physicalName: "hue",
        values: ["red"],
      },
      "sql/app/rights.sql": [
        "CREATE VIEW app.v AS SELECT 1 AS x;",
        `GRANT SELECT ON TABLE app.v TO ${USER};`,
      ].join("\n"),
    })
    await inTarget(EMPTY, async (url) => {
      await establish(url, same)
      // Складений тип `PUBLIC` відкриває сам: без `REVOKE` перелік, що його
      // заміняє, нічого б не розширив
      await query(
        url,
        `drop view app.v;
         create table app.v (x integer) partition by range (x);
         drop type app.hue;
         create type app.hue as (a integer);
         revoke all on type app.hue from public`
      )
      expect(
        await query(
          url,
          `select c.relkind, t.typtype
           from pg_class c, pg_type t
           where c.oid = 'app.v'::regclass and t.oid = 'app.hue'::regtype`
        )
      ).toEqual([{ relkind: "p", typtype: "c" }])
      const artifact = planned(await plan(url, same))
      expect(artifact.permissionItems).toEqual([
        {
          token: "access:app.v",
          summary: [`grants SELECT on relation app.v to ${USER}`],
        },
        {
          token: "access:type:app.hue",
          summary: ["grants USAGE on type app.hue to public"],
        },
      ])
    })
  })

  it("asks nothing for an added attribute of an existing table", async () => {
    const before = await compiled({ [PARTY]: party() })
    const after = await compiled({
      [PARTY]: party([attribute("extra", { id: uuid(9301) })]),
    })
    await inTarget(EMPTY, async (url) => {
      await establish(url, before)
      const artifact = planned(await plan(url, after))
      // Нова колонка справді дістає власне право ролі команд
      expect(
        artifact.steps.some((s) => /GRANT .*\(\s*"?extra"?\s*\)/i.test(s.sql))
      ).toBe(true)
      expect(artifact.permissionItems).toEqual([])
      expect(artifact.requiredPermissions).toEqual([])
    })
  })

  it("asks for an existing function whose ACL is empty", async () => {
    const same = await model([
      fn("app.f(p integer)"),
      close("app.f(integer)"),
      open("app.f(integer)", USER),
    ])
    await inTarget(EMPTY, async (url) => {
      await establish(url, same)
      await query(
        url,
        `revoke all on function app.f(integer) from public, ${USER}, current_user`
      )
      // Рядків прав немає, але функція є: про це й випадок
      expect(
        await query(
          url,
          `select p.proacl is not null as explicit,
             (select count(*)::int from aclexplode(p.proacl)) as rights
           from pg_proc p where p.oid = 'app.f(integer)'::regprocedure`
        )
      ).toEqual([{ explicit: true, rights: 0 }])
      const artifact = planned(await plan(url, same))
      expect(artifact.requiredPermissions).toEqual([
        "drift",
        "access:function:app.f",
      ])
      const refused = await apply(url, artifact, same, ["drift"])
      expect(refused.status).toBe("refused")
      expect(refused.diagnostics.map((d) => d.params.items)).toEqual([
        "access:function:app.f",
      ])
      const done = await apply(url, artifact, same, [
        "drift",
        "access:function:app.f",
      ])
      expect(done.status).toBe("committed")
    })
  })

  it("judges a function with changed arguments by the overloads it replaces", async () => {
    const before = await model([
      fn("app.one(p integer)"),
      close("app.one(integer)"),
      // Одне зняте перевантаження відкрите, друге закрите
      fn("app.two(p integer)"),
      fn("app.two(p date)"),
      close("app.two(date)"),
      fn("app.held(p integer)"),
    ])
    const after = await model([
      fn("app.one(p text)"),
      fn("app.two(p text)"),
      fn("app.held(p text)"),
    ])
    await inTarget(EMPTY, async (url) => {
      await establish(url, before)
      const artifact = planned(await plan(url, after))
      expect(artifact.permissionItems).toEqual([
        {
          token: "access:function:app.one",
          summary: ["grants EXECUTE on function app.one(text) to public"],
        },
        {
          token: "access:function:app.two",
          summary: ["grants EXECUTE on function app.two(text) to public"],
        },
      ])
    })
  })
})
