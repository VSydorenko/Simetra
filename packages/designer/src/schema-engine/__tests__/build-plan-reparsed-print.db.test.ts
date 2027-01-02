import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { compile, loadSqlParser } from "simetra/compiler"
import { reverseGenerate } from "simetra/schema"
import {
  acceptDebt,
  catalog,
  customTable,
  uuid,
} from "../../../../simetra/test/support"
import { query } from "../../__tests__/support/db"
import {
  applyArtifact,
  codes,
  compiled,
  EMPTY,
  establish,
  engine,
  errors,
  inTarget,
  plan,
  planned,
  targetScope,
  useBuildPlanRoles,
} from "./build-plan.support"
import { cat, col, ct, idCol, moved, pass, u } from "./move-group.support"

useBuildPlanRoles()

/** Модель прийнятої бази — так, як її записує `introspect`. */
async function adopted(url: string) {
  const extracted = await engine.extract({ url }, targetScope)
  const reversed = await reverseGenerate(extracted.model, {
    project: {
      name: "Adopted",
      defaultSchema: "app",
      attributeCase: "camelCase",
    },
    existing: new Map(),
    newId: () => randomUUID(),
    schemaPath: (_file, schemaFile) => `schemas/${schemaFile}`,
    parse: await loadSqlParser(),
  })
  expect(reversed.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  const result = await compile(await acceptDebt(reversed.files))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

describe("a cast over an array, which Postgres prints differently after a reload (#1795)", () => {
  it.each([
    ["check", "constraint k check (status in ('b', 'a'))", ""],
    [
      "index",
      "k int",
      "create index goods_ix on app.goods (k) where status in ('b', 'a');",
    ],
    [
      "exclude",
      "k int, constraint x exclude (k with =) where (status in ('b', 'a'))",
      "",
    ],
    [
      "policy",
      "k int",
      "alter table app.goods enable row level security; create policy p on app.goods using (status in ('b', 'a'));",
    ],
    [
      "default",
      "ok boolean default ('a'::varchar in ('b'::varchar, 'a'::varchar))",
      "",
    ],
  ])("plans an adopted table with it in: %s", async (_kind, column, after) => {
    await inTarget(
      `create schema app;
       create table app.goods (id uuid primary key, status varchar(10), ${column});
       ${after}`,
      async (url) => {
        const model = await adopted(url)
        const outcome = await plan(url, model)
        expect(errors(outcome)).toEqual([])
        await applyArtifact(url, planned(outcome), model)
        expect((await plan(url, model)).status).toBe("unchanged")
      }
    )
  })

  // Свідок дрейфу для marker з іншою версією відбитка — лише модель, а в ній
  // лежить перший друк
  it("sees no drift in a database applied before the prints had one form, and sees a real one", async () => {
    await inTarget(
      `create schema app;
       create table app.goods (id uuid primary key, status varchar(10),
         constraint k check (status in ('b', 'a')));`,
      async (url) => {
        const model = await adopted(url)
        await applyArtifact(url, planned(await plan(url, model)), model)
        const old = await query(
          url,
          `update simetra.marker set fingerprint_version = 3,
             catalog = replace(catalog::text,
               'ARRAY[(''b''::character varying)::text, (''a''::character varying)::text]',
               '(ARRAY[''b''::character varying, ''a''::character varying])::text[]')::jsonb
           where position('ARRAY[(''b''::character varying)::text' in catalog::text) > 0
           returning 1`
        )
        expect(old).toHaveLength(1)
        const same = await plan(url, model)
        expect(errors(same)).toEqual([])
        expect(codes(same)).toContain("apply.drift-partial")
        expect(same.status).toBe("unchanged")

        await query(
          url,
          `alter table app.goods drop constraint k,
             add constraint k check (status in ('b', 'c'))`
        )
        expect(planned(await plan(url, model)).drift?.paths).toEqual([
          "tables.app.goods.checks.k",
        ])
      }
    )
  })

  it("moves a group whose table has it", async () => {
    const status = col(7412, "status", "status", { type: "String", length: 10 })
    const before = await compiled({
      [ct("Good")]: customTable("Good", {
        id: uuid(7401),
        physicalName: "goods",
        kindLabel: "good",
        columns: [
          idCol(7410),
          col(7411, "title", "title", { type: "Text", notNull: true }),
          status,
        ],
        primaryKey: { name: "goods_pkey", columns: ["id"] },
        checks: [{ name: "goods_status", expression: "status in ('b', 'a')" }],
      }),
    })
    const after = await compiled({
      [cat("Good")]: catalog("Good", {
        id: uuid(7401),
        physicalName: "good",
        kindLabel: "good",
        numbering: false,
        descriptionLength: 100,
        attributes: [status],
      }),
    })
    await inTarget(EMPTY, async (url) => {
      await establish(url, before)
      // Крок плану створює правило вже у сталій формі, а наявна база — ні
      await query(
        url,
        `alter table app.goods drop constraint goods_status,
           add constraint goods_status check (status in ('b', 'a'))`
      )
      const [rule] = await query<{ print: string }>(
        url,
        "select pg_get_constraintdef(oid) as print from pg_constraint where conname = 'goods_status'"
      )
      expect(rule!.print).toContain("])::text[]")
      await query(url, `insert into app.goods values ('${u(1)}', 'G', 'a')`)
      const artifact = await pass(
        url,
        after,
        [
          moved("goods", {
            id: "id",
            description: "goods.title",
            status: "goods.status",
          }),
        ],
        // Перший об'єкт виду в базі відкриває схему ролі користувача. Переліку
        // значень новий `status` не має, тож його правило справді зникає
        { allow: ["access:schema:app", "remove:app.goods"] }
      )
      expect(
        artifact.groupRules?.lost.map((r) => `${r.kind} ${r.name}`)
      ).toEqual(["check goods_status"])
      expect(await query(url, "select status from app.good")).toEqual([
        { status: "a" },
      ])
    })
  })
})
