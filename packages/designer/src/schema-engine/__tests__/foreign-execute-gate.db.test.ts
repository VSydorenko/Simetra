import pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { promotionRecordHash, type PromotionRecord } from "simetra/compiler"
import {
  buildPlan,
  dataGuardSql,
  executePlan,
  intentStep,
  preservationPlan,
  rehearsalReport,
  tableKey,
  type ApplyDatabase,
  type DataTable,
  type ExecutablePlan,
} from "simetra/schema"
import { asSuperuser, query } from "../../__tests__/support/db"
import {
  applyArtifact,
  compiled,
  dbs,
  EMPTY,
  engine,
  errors,
  establish,
  inTarget,
  NOTES,
  notes,
  params,
  plan,
  planned,
  planPromotion,
  promoted,
  SESSION_OWNER,
  STRANGER,
  useBuildPlanRoles,
  type Json,
} from "./build-plan.support"
import {
  apply,
  BASE,
  exists,
  inTarget as inRunnerTarget,
  ledger,
  options,
  PLAN_HASH,
  planFor,
  step,
  stubRehearsal,
  useExecutePlanSetup,
} from "./execute-plan.support"

/**
 * Місця перепису `EXECUTE` (спека `2026-12-25-sql-origin-design.md` §5.1
 * «Коли»); сам перепис — `packages/simetra/test/db/foreign-execute.db.test.ts`.
 * DB-рівень: чи виконалась функція до відмови, знає лише сервер. Ознака —
 * `NOTICE`: відкат його не стирає, і він діє в транзакції лише для читання.
 * Файл послідовний: слід збирає шпигун на спільному прототипі клієнта.
 */

useBuildPlanRoles()
useExecutePlanSetup()

const CODE = "plan.foreign-function-executable"

/** Функція поза текою, відкрита всім, що лишає слід виконання. */
const OPEN = `
  create schema ops;
  grant usage on schema ops to public;
  create function ops.f(v text) returns text language plpgsql immutable as
    $f$ begin raise notice 'hit:ops.f'; return v; end $f$;`

/** Результат `run` і функції, що під час нього виконались. */
async function traced<T>(
  run: () => Promise<T>
): Promise<{ value: T; hits: string[] }> {
  const hits = new Set<string>()
  const emit = pg.Client.prototype.emit
  const spy = vi
    .spyOn(pg.Client.prototype, "emit")
    .mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const text = (args[1] as { message?: string } | undefined)?.message
      if (args[0] === "notice" && text?.startsWith("hit:") === true)
        hits.add(text.slice(4))
      return Reflect.apply(emit, this, args) as boolean
    })
  try {
    return { value: await run(), hits: [...hits] }
  } finally {
    spy.mockRestore()
  }
}

/** Порт, чий перепис порожній: контроль, що далі функція справді виконується. */
const blind = (db: ApplyDatabase): ApplyDatabase => ({
  statement: (target, sql) => db.statement(target, sql),
  transaction: (target, end, fn) =>
    db.transaction(target, end, (tx) =>
      fn({
        ...tx,
        query: <R extends Record<string, unknown>>(
          sql: string,
          values?: readonly unknown[]
        ) =>
          sql.includes("function_rows AS (")
            ? Promise.resolve([] as R[])
            : tx.query<R>(sql, values),
      })
    ),
})

describe("plan", () => {
  it("refuses before the CHECK probe of a backfill runs the function", async () => {
    const model = (type: Json) =>
      compiled({
        [NOTES]: {
          ...(notes(type) as unknown as Json),
          checks: [{ name: "notes_note_check", expression: "app.fine(note)" }],
        },
        "sql/app/fine.sql":
          "CREATE FUNCTION app.fine(v text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$ BEGIN RETURN true; END $$;",
      })
    const before = await model({ type: "String", length: 20 })
    const after = await model({
      type: "String",
      length: 20,
      notNull: true,
      default: "'n/a'",
    })
    await inTarget(EMPTY, async (url) => {
      await establish(url, before)
      await query(
        url,
        `insert into app.notes (id, note) values (gen_random_uuid(), null);
         ${OPEN}
         create or replace function app.fine(v text) returns boolean
           language plpgsql immutable set search_path = ''
           as $$ begin return ops.f(v) is not null; end $$;`
      )
      const control = await traced(() =>
        buildPlan(
          engine,
          { ...dbs, reader: blind(dbs.reader) },
          after,
          { target: { url } },
          []
        )
      )
      expect(control.hits).toEqual(["ops.f"])
      const { value, hits } = await traced(() => plan(url, after))
      expect(errors(value)).toEqual([CODE])
      expect(params(value, CODE)[0]!.objects).toContain("ops.f(text)")
      expect(hits).toEqual([])
    })
  })

  it("refuses a plan with a promotion record", async () => {
    const p = await promoted()
    const control = await planPromotion(p, {
      settled: OPEN,
      reader: blind(dbs.reader),
    })
    expect(control.status).toBe("planned")
    const { value, hits } = await traced(() =>
      planPromotion(p, { settled: OPEN })
    )
    expect(errors(value)).toEqual([CODE])
    expect(hits).toEqual([])
  })

  // Чужий власник об'єкта межі сам стає суб'єктом перепису: порада міняти
  // власника функції була б не про ту ваду
  it("names a foreign owner in the boundary before the function, and then the function", async () => {
    const model = await compiled({ [NOTES]: notes() })
    await inTarget(EMPTY, async (url) => {
      await establish(url, model)
      await query(
        asSuperuser(url),
        `${OPEN} alter table app.notes owner to ${STRANGER};`
      )
      expect(errors(await plan(url, model))).toEqual(["plan.owner-mismatch"])
      await query(
        asSuperuser(url),
        `alter table app.notes owner to ${SESSION_OWNER}`
      )
      expect(errors(await plan(url, model))).toEqual([CODE])
    })
  })

  it("refuses a trigger added past the folder, with EXECUTE on its function closed", async () => {
    const model = await compiled({ [NOTES]: notes() })
    await inTarget(EMPTY, async (url) => {
      await establish(url, model)
      // Власника функції міняє лише суперкористувач
      await query(
        asSuperuser(url),
        `create schema ops;
         create function ops.touch() returns trigger language plpgsql
           as $$ begin return new; end $$;
         create trigger stray before update on app.notes
           for each row execute function ops.touch();
         revoke execute on function ops.touch() from public;
         alter function ops.touch() owner to ${STRANGER};`
      )
      const outcome = await plan(url, model)
      expect(errors(outcome)).toEqual(["engine.clone-failed"])
      expect(String(params(outcome, "engine.clone-failed")[0]!.detail)).toMatch(
        /CREATE TRIGGER stray .* ON app\.notes /
      )
    })
  })

  it("leaves functions past the folder in the schemas of the boundary to the engine", async () => {
    const model = await compiled({ [NOTES]: notes() })
    await inTarget(EMPTY, async (url) => {
      await establish(url, model)
      const stray = ["simetra", "app"].map(
        (schema) =>
          `create function ${schema}.stray() returns integer language sql as 'select 1';
           create aggregate ${schema}.stray_sum(integer) (sfunc = int4pl, stype = integer);`
      )
      await query(url, stray.join("\n"))
      const left = () =>
        query<{ name: string }>(
          url,
          "select oid::regprocedure::text as name from pg_proc where proname like 'stray%' order by 1"
        )
      expect(await left()).toHaveLength(4)
      const artifact = planned(await plan(url, model))
      expect(
        artifact.steps
          .map((s) => /^DROP \w+ "(\w+)"\."(stray\w*)"/.exec(s.sql))
          .flatMap((m) => (m === null ? [] : [`${m[1]}.${m[2]}`]))
          .sort()
      ).toEqual([
        "app.stray",
        "app.stray_sum",
        "simetra.stray",
        "simetra.stray_sum",
      ])
      await applyArtifact(url, artifact, model)
      expect(await left()).toEqual([])
    })
  })

  // Межа — бажані й застосовані схеми: функцію покинутої схеми зніме план, а не
  // спинить перепис
  it("counts a schema the folder left as the boundary", async () => {
    const before = await compiled({
      [NOTES]: notes(),
      "sql/aux/f.sql":
        "CREATE FUNCTION aux.f() RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = '' AS 'SELECT 1';",
    })
    const after = await compiled({ [NOTES]: notes() })
    await inTarget(EMPTY, async (url) => {
      await establish(url, before)
      const artifact = planned(await plan(url, after))
      expect(artifact.steps.map((s) => s.sql)).toContain(
        'DROP FUNCTION "aux"."f"()'
      )
      await applyArtifact(url, artifact, after)
    })
  })
})

/** План промоції `app.t` з кроком даних, що кличе `ops.f`. */
async function dataPlan(url: string): Promise<ExecutablePlan> {
  const id = "00000000-0000-4000-8000-000000000001"
  const table = { schema: "app", table: "t" }
  const fill = {
    column: "label",
    expression: "ops.f(c)",
    kind: "conversion" as const,
    type: "text",
  }
  const record: PromotionRecord = {
    format: 2,
    base: "0".repeat(64),
    result: "1".repeat(64),
    objectId: id,
    kind: "Catalog",
    tables: [{ id, schema: "app", from: "t", to: "t" }],
    columns: [
      {
        id: "00000000-0000-4000-8000-000000000011",
        sourceId: "00000000-0000-4000-8000-000000000012",
        ...table,
        from: "id",
        to: "id",
      },
    ],
    typeChanges: [],
    dataSteps: [
      {
        names: "beforeRenames",
        ...table,
        key: "id",
        column: fill.column,
        expression: fill.expression,
        kind: fill.kind,
      },
    ],
    retired: [],
    relaxed: [],
    tightened: [],
    rowLevelSecurity: [],
    deleteSemantics: [],
    conversions: [],
    movedUnits: [],
    rewrittenUnits: [],
    contractChanges: [],
  }
  const data: DataTable[] = [
    {
      temp: "simetra_fill_1",
      before: { ...table, key: "id" },
      after: { ...table, key: "id" },
      columns: [
        { step: "d1", ...fill, guard: dataGuardSql(table, fill, "compare") },
      ],
      triggers: [],
    },
  ]
  const key = tableKey("app", "t")
  const preservation = preservationPlan(
    record,
    {
      steps: [],
      tablesNewToOld: new Map([[key, key]]),
      tempNames: new Map(),
      columns: [],
    },
    {
      tables: [
        {
          schema: "app",
          name: "t",
          origin: { objectId: id },
          rowLevelSecurity: "off",
          columns: [],
          primaryKey: { name: "t_pkey", columns: ["id"] },
          uniques: [],
          checks: [],
          foreignKeys: [],
          indexes: [],
        },
      ],
    },
    new Map(),
    data
  )
  const add = intentStep("ALTER TABLE app.t ADD COLUMN label text", [
    { schema: "app", name: "t" },
  ])
  return planFor(url, [{ ...add, id: "s1" }], {
    // Без перевірки тіл промоцію не застосувати
    plpgsqlCheck: "transient",
    promotion: {
      recordHash: await promotionRecordHash(record),
      record,
      preservation,
      columns: [],
      canonicalNames: [],
      conversions: [],
      data,
    },
  })
}

const rehearse = {
  ...options,
  mode: "rehearse",
  rehearsal: stubRehearsal,
} as const

describe("apply and rehearsal", () => {
  it("refuse a function opened after the plan before a data step runs it", async () => {
    await inRunnerTarget(`${BASE} ${OPEN}`, async (url) => {
      const artifact = await dataPlan(url)
      const run = (db: ApplyDatabase, o: Parameters<typeof executePlan>[3]) =>
        traced(() => executePlan(db, { url }, artifact, o))
      // Репетиція без перепису — і контроль, і звіт, без якого промоцію не
      // застосувати
      const control = await run(blind(apply), rehearse)
      expect(control.hits).toEqual(["ops.f"])
      if (control.value.status !== "rolledBack")
        throw new Error(`control rehearsal: ${control.value.status}`)
      const report = rehearsalReport(PLAN_HASH, control.value.evidence)
      for (const o of [rehearse, { ...options, report }]) {
        const { value, hits } = await run(apply, o)
        expect(value, o.mode).toMatchObject({
          status: "refused",
          diagnostics: [{ code: CODE, severity: "error" }],
        })
        expect(hits, o.mode).toEqual([])
      }
      expect(await ledger(url)).toEqual([])
      // Копія доказу не звіряє: суд іде на цілі
      const proof = await run(apply, { ...options, mode: "proof" })
      expect(proof).toMatchObject({
        value: { status: "committed" },
        hits: ["ops.f"],
      })
    })
  })

  it("refuse a function a step made executable, and change nothing", async () => {
    await inRunnerTarget(`${BASE} create schema ops;`, async (url) => {
      const artifact = await planFor(url, [
        step("s1", "CREATE TABLE app.n (id int)"),
        step(
          "s2",
          "CREATE FUNCTION ops.opened() RETURNS integer LANGUAGE sql AS 'SELECT 1'"
        ),
      ])
      for (const o of [rehearse, options]) {
        const outcome = await executePlan(apply, { url }, artifact, o)
        expect(outcome, o.mode).toMatchObject({
          status: "refused",
          diagnostics: [{ code: CODE, severity: "error" }],
        })
        expect(outcome.diagnostics[0]!.params!.objects).toContain(
          "ops.opened()"
        )
      }
      expect(await exists(url, "app.n")).toBe(false)
      expect(await ledger(url)).toEqual([])
    })
  })
})
