import type { PlanOutcome } from "simetra/schema"
import { expect, it } from "vitest"
import { catalog, customTable, uuid } from "../../../../simetra/test/support"
import { query } from "../../__tests__/support/db"
import {
  compiled,
  EMPTY,
  establish,
  inTarget,
  settle,
  useBuildPlanRoles,
} from "./build-plan.support"
import {
  cat,
  col,
  ct,
  idCol,
  moved,
  pass,
  planGroup,
  u,
} from "./move-group.support"

/**
 * Опубліковані таблиці й доменні колонки групи (спека промоції §5, «Публікації»
 * і «Доменні колонки»). Рівень DB: чи прийме база `UPDATE` без `REPLICA IDENTITY`
 * і хто читає колонку домену, знає лише Postgres.
 */
useBuildPlanRoles()

const anchor = { [cat("Anchor")]: catalog("Anchor", { id: uuid(7900) }) }

/** `key: "dropped"` — регістр з новим ключем, `"kept"` — довідник. */
const CASES = [
  {
    key: "dropped",
    setup:
      "alter table T replica identity full; create publication P for table T",
  },
  { key: "dropped", setup: "alter table T replica identity nothing" },
  {
    key: "dropped",
    setup:
      "alter table T replica identity nothing; create publication P for table T with (publish = 'insert')",
  },
  {
    key: "dropped",
    setup:
      "alter table T replica identity using index T_code_key; create publication P for table T",
  },
  {
    key: "kept",
    setup:
      "alter table T replica identity using index T_code_key; create publication P for table T",
  },
  {
    key: "kept",
    setup:
      "alter table T replica identity using index T_pkey; create publication P for table T",
  },
  {
    key: "kept",
    setup:
      "alter table T replica identity full; create publication P for table T",
  },
  { key: "kept", setup: "create publication P for table T (id, zone)" },
] as const
const STOPPED = [
  {
    key: "dropped",
    setup:
      "alter table T replica identity nothing; create publication P for table T",
    error: "does not have a replica identity",
  },
  {
    key: "dropped",
    setup: "create publication P for table T (id, zone)",
    error: "cannot update table",
  },
  {
    key: "kept",
    setup: "create view app.watch as select nn from T",
    reader: "view app.watch",
  },
  {
    key: "kept",
    setup:
      "create table app.other (id integer); alter table app.other enable row level security; create policy watch on app.other using (exists (select from T where nn = 'x'))",
    reader: "policy watch on app.other",
  },
] as const

const old = (n: number) => ({
  [ct(`Rate${n}`)]: customTable(`Rate${n}`, {
    id: uuid(8000 + n),
    physicalName: `rates${n}`,
    kindLabel: `rate${n}`,
    columns: [
      idCol(80000 + n * 10),
      col(80001 + n * 10, "zone", "zone", { type: "Integer", notNull: true }),
      col(80002 + n * 10, "code", "code", { type: "Text", notNull: true }),
      col(80003 + n * 10, "nn", "nn", { type: "Raw", pgType: "app.nn" }),
    ],
    primaryKey: { name: `rates${n}_pkey`, columns: ["id"] },
    uniques: [{ name: `rates${n}_code_key`, columns: ["code"] }],
  }),
})
const now = (n: number, key: "dropped" | "kept") => {
  const id = uuid(80001 + n * 10)
  const mark = col(80002 + n * 10, "code", "code", {
    type: "String",
    length: 9,
  })
  const shared = {
    id: uuid(8000 + n),
    physicalName: `rate${n}`,
    kindLabel: `rate${n}`,
  }
  return key === "kept"
    ? {
        [cat(`Rate${n}`)]: catalog(`Rate${n}`, {
          ...shared,
          numbering: false,
          attributes: [
            { id, name: "zone", physicalName: "zone", type: "Integer" },
            mark,
          ],
        }),
      }
    : {
        [`information-registers/Rate${n}/Rate${n}.meta.json`]: {
          ...shared,
          kind: "InformationRegister",
          name: `Rate${n}`,
          dimensions: [
            { id, name: "zone", physicalName: "zone", type: "Integer" },
          ],
          resources: [mark],
        },
      }
}
const domain = { "sql/app/nn.sql": "CREATE DOMAIN app.nn AS text NOT NULL;" }
const group = (n: number, key: "dropped" | "kept") =>
  moved(`rates${n}`, {
    ...(key === "kept" ? { id: "id" } : {}),
    zone: "zone",
    code: "code",
  })
const prepare = (n: number, setup: string) =>
  `insert into app.rates${n} values ('${u(n + 1)}', ${n}, 'c${n}', 'x'); ${setup
    .replaceAll("publication P", `publication pub_${n}`)
    .replaceAll(/\bT(?=_|\b)/g, (_m, at: number, all: string) =>
      all[at + 1] === "_" ? `rates${n}` : `app.rates${n}`
    )};`

it("writes a published table and leaves the chosen replica identity to the desired state", async () => {
  const all = CASES.map((c, n) => ({ ...c, n }))
  const before = await compiled({
    ...anchor,
    ...domain,
    ...Object.assign({}, ...all.map(({ n }) => old(n))),
  })
  const after = await compiled({
    ...anchor,
    ...Object.assign({}, ...all.map(({ n, key }) => now(n, key))),
  })
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    for (const { n, setup } of all) await query(url, prepare(n, setup))
    await settle(url)
    await pass(
      url,
      after,
      all.map(({ n, key }) => group(n, key)),
      // `zone` і `code` більше не обов'язкові, `code` ще й не унікальна
      { allow: all.map(({ n }) => `remove:app.rates${n}`) }
    )
    for (const { n, setup } of all)
      expect(
        await query(
          url,
          `select zone, code, simetra_old_code as old, simetra_old_nn as nn from app.rate${n}`
        ),
        setup
      ).toEqual([{ zone: n, code: `c${n}`, old: `c${n}`, nn: "x" }])
  })
}, 300_000)

it("stops before anything is written where Postgres cannot take the move", async () => {
  const all = STOPPED.map((c, n) => ({ ...c, n: n + 20 }))
  const before = await compiled({
    ...anchor,
    ...domain,
    ...Object.assign({}, ...all.map(({ n }) => old(n))),
  })
  await inTarget(EMPTY, async (url) => {
    await establish(url, before)
    for (const { n, setup } of all) await query(url, prepare(n, setup))
    await settle(url)
    const seen: unknown[] = []
    for (const { n, key } of all) {
      const outcome: PlanOutcome = await planGroup(
        url,
        await compiled({
          ...anchor,
          ...domain,
          ...Object.assign(
            {},
            ...all.filter((x) => x.n !== n).map((x) => old(x.n))
          ),
          ...now(n, key),
        }),
        [group(n, key)]
      )
      seen.push([
        outcome.status,
        outcome.diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => [d.code, d.params?.error ?? d.params?.object]),
      ])
    }
    // Читача доменної колонки план називає до кроків, решту зупиняє база
    expect(seen).toEqual(
      all.map((c) => [
        "refused",
        [
          "reader" in c
            ? ["plan.promotion-unsupported", c.reader]
            : ["apply.step-failed", expect.stringContaining(c.error)],
        ],
      ])
    )
  })
}, 300_000)
