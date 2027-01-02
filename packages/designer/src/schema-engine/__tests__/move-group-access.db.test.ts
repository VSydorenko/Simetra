import pg from "pg"
import { expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  serializePlan,
  serializeRehearsal,
  type ApplyDatabase,
  type RowAccess,
} from "simetra/schema"
import { PLATFORM_ROLES } from "simetra/model"
import {
  acceptDebt,
  customTable,
  ORG_ADMIN_ID,
  policyDomain,
  profileLayer,
  uuid,
  type Layer,
} from "../../../../simetra/test/support"
import {
  query,
  seedRuntimeActor,
  withIdentityTarget,
} from "../../__tests__/support/db"
import { ANON, establish, USER, writer, type Json } from "./build-plan.support"
import {
  cat,
  col,
  ct,
  fromFile,
  idCol,
  moved,
  planGroup,
  rehearseGroup,
  reportOf,
  u,
} from "./move-group.support"

/**
 * «Хто скільки бачить» (спека промоції §8.4) на справжній репетиції. Рівень DB:
 * видимість рядка судять гранти й політики Postgres.
 */
const adopted = (n: number, name: string, columns: Json[]) =>
  customTable(name, {
    id: uuid(n),
    physicalName: `old_${name.toLowerCase()}`,
    kindLabel: `old_${name.toLowerCase()}`,
    scope: "none",
    rowLevelSecurity: "enabled",
    columns: [idCol(n * 10), ...columns],
    primaryKey: { name: `old_${name.toLowerCase()}_pkey`, columns: ["id"] },
  })
const kind = (n: number, name: string, rest: Json = {}) => ({
  id: uuid(n),
  kind: "Catalog",
  name,
  physicalName: name.toLowerCase(),
  kindLabel: `old_${name.toLowerCase()}`,
  scope: "none",
  numbering: false,
  descriptionLength: 100,
  ...rest,
})
const text = (n: number, name: string) => col(n, name, name, { type: "Text" })
const org = (n: number) =>
  col(n, "org", "org_id", { type: "UUID", notNull: true })
const zone = col(8132, "zone", "zone", { type: "Integer" })
const value = col(8133, "value", "value", { type: "Integer" })

const OLD = {
  [ct("Notice")]: adopted(8101, "Notice", [org(8111), text(8112, "title")]),
  [ct("Paper")]: {
    ...adopted(8102, "Paper", []),
    schema: "app",
  },
  [ct("Rate")]: adopted(8103, "Rate", [org(8131), zone, value]),
  [ct("Broken")]: adopted(8105, "Broken", [text(8151, "note")]),
  [ct("Escape")]: adopted(8106, "Escape", []),
}
const NEW = {
  [cat("Notice")]: kind(8101, "Notice", {
    scope: "org",
    attributes: [text(8112, "title")],
  }),
  [cat("Paper")]: kind(8102, "Paper", {
    schema: "app",
    publicRead: "anon",
  }),
  "information-registers/Rate/Rate.meta.json": {
    id: uuid(8103),
    kind: "InformationRegister",
    name: "Rate",
    physicalName: "rate",
    kindLabel: "old_rate",
    scope: "org",
    dimensions: [zone],
    resources: [value],
  },
  [cat("Broken")]: kind(8105, "Broken"),
  [cat("Escape")]: kind(8106, "Escape"),
}
const policy = (
  table: string,
  role: string,
  using: string,
  schema = "public"
) =>
  `GRANT SELECT ON ${schema}.${table} TO ${role};
CREATE POLICY ${table}_read ON ${schema}.${table} FOR SELECT TO ${role} USING (${using});`
const leaveRole = (body: string) =>
  `CREATE OR REPLACE FUNCTION public.leave_role() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN ${body}; RETURN true; END $$`
/**
 * Функцію, що виходить з ролі, компілятор у файлах відхиляє, а стара база її
 * мати може: тіло міняється лише на час читання й зникає з його відкатом.
 */
const escaping: ApplyDatabase = {
  statement: (t, sql) => writer.statement(t, sql),
  transaction: (t, end, fn) =>
    writer.transaction(t, end, (tx) =>
      fn({
        extract: (scope) => tx.extract(scope),
        async query(sql, params) {
          const rows = await tx.query(sql, params)
          if (sql === "SAVEPOINT simetra_access")
            await tx.query(leaveRole("EXECUTE concat('RES', 'ET ROLE')"))
          return rows as never
        },
      })
    ),
}
const claims = "current_setting('request.jwt.claims')::json"
const OLD_SQL: Record<string, string> = {
  "custom-tables/Notice/Notice.sql": policy(
    "old_notice",
    USER,
    "title LIKE 'old%'"
  ),
  // Гість, якого рантайм не впустив би, не побачив би нічого
  "custom-tables/Paper/Paper.sql": `GRANT USAGE ON SCHEMA app TO ${ANON};
${policy(
  "old_paper",
  ANON,
  `${claims} ->> 'sub' <> '' AND (${claims} ->> 'is_anonymous')::boolean`,
  "app"
)}`,
  "custom-tables/Rate/Rate.sql": policy("old_rate", USER, "true"),
  "custom-tables/Broken/Broken.sql": policy(
    "old_broken",
    USER,
    "1 / (length(note) - length(note)) = 1"
  ),
  "custom-tables/Escape/Escape.sql": policy(
    "old_escape",
    USER,
    "public.leave_role()"
  ),
  "sql/public/leave-role.sql": `${leaveRole("NULL")};
GRANT EXECUTE ON FUNCTION public.leave_role() TO ${USER};`,
}

const broken = "FROM public.broken b"
/** `broken.note` нового реквізиту не має: після переходу це відкладена колонка. */
const READS = {
  "sql/public/reads.sql": `CREATE VIEW public.broken_open AS SELECT DISTINCT pg_catalog.to_jsonb(b) AS x ${broken};
GRANT SELECT ON public.broken_open TO ${USER};
CREATE VIEW public.broken_caller WITH (security_invoker = true) AS SELECT DISTINCT pg_catalog.to_jsonb(b) AS x ${broken};
GRANT SELECT ON public.broken_caller TO ${USER};
CREATE VIEW public.broken_command AS SELECT DISTINCT pg_catalog.to_jsonb(b) AS x ${broken};
GRANT SELECT ON public.broken_command TO ${PLATFORM_ROLES.command};`,
}

async function modelOf(
  kinds: Layer,
  sql: Record<string, string> = {}
): Promise<CompiledModel> {
  const files = new Map([
    ...policyDomain(profileLayer(), kinds),
    ...Object.entries(sql),
  ])
  const result = await compile(await acceptDebt(files))
  expect(
    result.diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => `${d.code} ${d.message}`)
  ).toEqual([])
  return result.model!
}

it("counts by key who gains and who loses rows, and never takes an unread table for zero", async () => {
  const [before, after] = await Promise.all([
    modelOf(OLD, OLD_SQL),
    modelOf(NEW),
  ])
  await withIdentityTarget(async (url) => {
    await establish(url, before)
    const owner = new pg.Client({ connectionString: url })
    await owner.connect()
    const [one, two] = await (async () => {
      const first = await seedRuntimeActor(owner, [ORG_ADMIN_ID])
      const second = await seedRuntimeActor(owner, [ORG_ADMIN_ID])
      return [first, second]
    })().finally(() => owner.end())
    await query(
      url,
      `insert into old_notice select gen_random_uuid(), '${two.org}', 'old ' || n from generate_series(1, 10) n;
       insert into old_notice select gen_random_uuid(), '${one.org}', 'new ' || n from generate_series(1, 10) n;
       insert into app.old_paper values ('${u(1)}'), ('${u(2)}');
       insert into old_rate values ('${u(3)}', '${one.org}', null, 1), ('${u(4)}', '${one.org}', 1, 2);
       insert into old_broken values ('${u(8)}', 'x'); insert into old_escape values ('${u(9)}')`
    )
    const group = [
      moved(
        "old_notice",
        { id: "id", org_id: "org_id", title: "title" },
        {},
        "public"
      ),
      moved("old_paper", { id: "id" }, {}, "app"),
      moved(
        "old_rate",
        { org_id: "org_id", zone: "zone", value: "value" },
        {},
        "public"
      ),
      moved("old_broken", { id: "id" }, {}, "public"),
      moved("old_escape", { id: "id" }, {}, "public"),
    ]
    // Сам перехід відкрив би старе значення — відмова ще до нього
    const exposing = await planGroup(url, await modelOf(NEW, READS), group)
    expect(
      exposing.diagnostics.flatMap(({ code, params }) =>
        code.startsWith("plan.deferred") ? [[code, params!.places]] : []
      )
    ).toEqual([
      [
        "plan.deferred-exposed",
        "public.broken_open: sql/public/reads.sql:1 whole row",
      ],
      [
        "plan.deferred-read",
        "public.broken_caller: sql/public/reads.sql:3 whole row\npublic.broken_command: sql/public/reads.sql:5 whole row",
      ],
    ])
    expect(exposing.status).toBe("refused")
    const artifact = fromFile(await planGroup(url, after, group))
    const accessOf = async (
      db?: ApplyDatabase,
      clock?: () => number
    ): Promise<RowAccess> => {
      const outcome = await rehearseGroup(url, artifact, after, db, clock)
      const report = serializeRehearsal(reportOf(artifact, outcome))
      // Людей немає ні у звіті, ні в плані, ні в діагностиках
      for (const file of [
        report,
        serializePlan(artifact),
        JSON.stringify(outcome.diagnostics),
      ])
        for (const { user } of [one, two]) expect(file).not.toContain(user)
      if (outcome.status !== "rolledBack") throw new Error(outcome.status)
      return outcome.access!
    }

    const access = await accessOf(escaping)
    const of = (table: string, subjects: number, reason: string) => ({
      schema: "public",
      table,
      reason,
      subjects,
    })
    expect(access).toMatchObject({
      people: 2,
      counted: 3,
      notCounted: 0,
      changesTotal: 4,
    })
    expect(
      access.changes.map(({ subject, table, gained, lost }) => [
        subject,
        table,
        gained,
        lost,
      ])
    ).toEqual([
      // Десять інших рядків замість десяти: кількість та сама
      [{ kind: "user", id: one.user }, "old_notice", 10, 10],
      // Ні гранту, ні `USAGE` на схему не було: це нуль рядків, а не «не перевірено»
      ...[one.user, two.user]
        .sort()
        .map((id) => [{ kind: "user", id }, "old_paper", 2, 0]),
      [{ kind: "user", id: two.user }, "old_rate", 0, 2],
    ])
    expect(access.notChecked).toHaveLength(2)
    expect(access.notChecked).toEqual(
      expect.arrayContaining([
        of("old_broken", 2, "22012"),
        of("old_escape", 2, "role"),
      ])
    )

    // Людина лише з одним числом дала б хибну різницю: «після» вона не дочитала
    const last = [one.user, two.user].sort()[1]!
    let now = 0
    let reads = 0
    const slow: ApplyDatabase = {
      statement: (t, sql) => writer.statement(t, sql),
      transaction: (t, end, fn) =>
        writer.transaction(t, end, (tx) =>
          fn({
            extract: (scope) => tx.extract(scope),
            query(sql, params) {
              if (JSON.stringify(params ?? []).includes(last)) {
                reads++
                if (reads === artifact.group!.tables.length + 1) now += 60_000
              }
              return tx.query(sql, params)
            },
          })
        ),
    }
    const cut = await accessOf(slow, () => now)
    expect(cut).toMatchObject({ people: 2, counted: 2, notCounted: 1 })
    expect(JSON.stringify(cut)).not.toContain(last)
  })
}, 300_000)
