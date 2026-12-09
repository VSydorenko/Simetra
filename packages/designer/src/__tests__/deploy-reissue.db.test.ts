import type pg from "pg"
import { describe, expect, it } from "vitest"
import {
  compile,
  FUNCTION_CLASSES,
  identityKey,
  type CompiledModel,
  type SqlUnit,
} from "simetra/compiler"
import { renderApplyState, renderDesiredState } from "simetra/schema"
import {
  acceptDebt,
  adminRoles,
  commandCoreLayer,
  policyDomain,
  profileLayer,
  readQueryLayer,
  superuserClient,
  uuid,
  withSql,
  type Layer,
} from "../../../simetra/test/support"
import { applyOn, planOn, withModelTarget } from "./support/db"

/**
 * Перевидання функцій раннером деплою (#679, спека промоції §7.2): після
 * кроків непорожнього плану кожна функція схем межі отримує новий кортеж
 * `pg_proc` у тій самій транзакції, а бажаний стан лишається тим самим.
 * DB-рівень: новий кортеж, його `xmin` і транзакцію зміни колонки видно лише
 * в каталозі справжнього Postgres.
 */

/** Схеми межі плану — список тесту, з яким звіряється `plan.scope.schemas`. */
const SCHEMAS = ["public", "simetra"]

const PROBE_FILE = "catalogs/ReissueProbe/ReissueProbe.meta.json"
const PROBE_TABLE = "public.reissue_probe"

/**
 * Власні функції застосунку: plpgsql, `LANGUAGE sql` і агрегат. Агрегат —
 * єдина функція схем межі, яку перевидати не можна (`pg_get_functiondef` його
 * не друкує): без нього перевірка доповнення була б порожньою.
 */
const APP_SQL = {
  "sql/public/reissue-app.sql": [
    "CREATE FUNCTION public.reissue_app_plpgsql(integer) RETURNS integer LANGUAGE plpgsql STABLE SET search_path = '' AS $$ BEGIN RETURN $1 + 1; END $$;",
    "CREATE FUNCTION public.reissue_app_sql(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT $1 + 2 $$;",
    "CREATE AGGREGATE public.reissue_app_sum(integer) (SFUNC = int4pl, STYPE = integer);",
  ].join("\n"),
}

/**
 * Довідник, чию колонку `note` змінює v2: розширення `varchar` змінює рядок
 * `pg_attribute`, але не текст жодної функції (оракул задачі 3a) — план без
 * зміни функцій, саме той випадок, де без перевидання ніщо не оновило б
 * кортежі `pg_proc`.
 */
const probeLayer = (length: number): Layer => ({
  [PROBE_FILE]: {
    id: uuid(67900),
    kind: "Catalog",
    name: "ReissueProbe",
    physicalName: "reissue_probe",
    kindLabel: "reissue_probe",
    scope: "none",
    attributes: [
      {
        id: uuid(67901),
        name: "note",
        physicalName: "note",
        type: "String",
        length,
      },
    ],
  },
})

async function reissueModel(noteLength: number): Promise<CompiledModel> {
  const files = withSql(
    policyDomain(
      readQueryLayer(),
      profileLayer(),
      commandCoreLayer(),
      adminRoles(),
      probeLayer(noteLength)
    ),
    { layer: {}, sql: APP_SQL }
  )
  const result = await compile(await acceptDebt(files))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

/**
 * Свідки по категоріях — літерали, а не вибірка за предикатом раннера.
 * Категорію кожного тест перевіряє з каталогу (`category`).
 */
const WITNESSES = {
  command: "public.ticket_save(jsonb,bigint,jsonb)",
  trigger: "public.ticket_simetra_effects()",
  platform: "simetra.has_right(text,text,text,uuid)",
  app: "public.reissue_app_plpgsql(integer)",
  sql: "public.reissue_app_sql(integer)",
} as const
const AGGREGATE = "public.reissue_app_sum(integer)"

/** Функції стану застосування в рендері `renderApplyState` — поза одиницями моделі. */
const STATE_FUNCTION =
  /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([^\s(]+\([^)]*\))/g

/**
 * Очікуваний набір незалежно від раннера: функційні одиниці відрендереного
 * бажаного стану без агрегатів плюс функції рендера стану застосування,
 * розв'язані через `to_regprocedure`. Нерозв'язана сигнатура — падіння, а не
 * тихий пропуск.
 */
async function expectedSet(
  client: pg.Client,
  model: CompiledModel
): Promise<string[]> {
  const units = renderDesiredState(model)
    .statements.filter((s) => s.kind === "unit")
    .map((s) => s.object)
    .filter((identity) => {
      const cls = identity.slice(0, identity.indexOf(":")) as SqlUnit["class"]
      return FUNCTION_CLASSES.has(cls) && cls !== "aggregate"
    })
    .map(identityKey)
  const state = [...renderApplyState(model).matchAll(STATE_FUNCTION)].map(
    (m) => m[1]!
  )
  expect(state.length).toBeGreaterThan(0)
  const { rows } = await client.query<{ sig: string; name: string | null }>(
    `SELECT s AS sig, pg_catalog.to_regprocedure(s)::text AS name
       FROM pg_catalog.unnest($1::text[]) AS s`,
    [[...units, ...state]]
  )
  expect(rows.filter((r) => r.name === null)).toEqual([])
  return [...new Set(rows.map((r) => r.name!))].sort()
}

interface ProcRow {
  name: string
  oid: string
  xmin: string
  aggregate: boolean
  extension: boolean
}

/** Кожна функція схем тесту з `xmin` кортежу й ознаками доповнення. */
async function procs(client: pg.Client): Promise<Map<string, ProcRow>> {
  const { rows } = await client.query<ProcRow>(
    `SELECT p.oid::pg_catalog.regprocedure::text AS name,
            p.oid::text AS oid,
            p.xmin::text AS xmin,
            p.prokind = 'a' AS aggregate,
            EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                     WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
                       AND d.objid = p.oid AND d.deptype = 'e') AS extension
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY($1::text[])`,
    [SCHEMAS]
  )
  return new Map(rows.map((r) => [r.name, r]))
}

interface WitnessRow {
  oid: string
  def: string
  acl: string | null
  config: string | null
  owner: string
}

/** Те, що перевидання мусить зберегти: текст, гранти, налаштування, власник. */
async function witnessRows(
  client: pg.Client
): Promise<Record<string, WitnessRow>> {
  const out: Record<string, WitnessRow> = {}
  for (const sig of Object.values(WITNESSES)) {
    const { rows } = await client.query<WitnessRow>(
      `SELECT p.oid::text AS oid,
              pg_catalog.pg_get_functiondef(p.oid) AS def,
              p.proacl::text AS acl,
              p.proconfig::text AS config,
              p.proowner::pg_catalog.regrole::text AS owner
         FROM pg_catalog.pg_proc p
        WHERE p.oid = pg_catalog.to_regprocedure($1)`,
      [sig]
    )
    expect(rows).toHaveLength(1)
    out[sig] = rows[0]!
  }
  return out
}

/** Категорія свідка з каталогу: свідок справді той, за кого його мають. */
async function category(client: pg.Client) {
  const { rows } = await client.query<{
    name: string
    lang: string
    trigger: boolean
    schema: string
  }>(
    `SELECT p.oid::pg_catalog.regprocedure::text AS name, l.lanname AS lang,
            p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype AS trigger,
            n.nspname AS schema
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_language l ON l.oid = p.prolang
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE p.oid = ANY(SELECT pg_catalog.to_regprocedure(s)
                          FROM pg_catalog.unnest($1::text[]) AS s)
      ORDER BY 1`,
    [Object.values(WITNESSES)]
  )
  return rows
}

/** `xmin` і typmod рядка `pg_attribute` колонки за `attrelid`+`attnum`. */
async function attributeRow(client: pg.Client, attnum: number) {
  const { rows } = await client.query<{ xmin: string; typmod: number }>(
    `SELECT a.xmin::text AS xmin, a.atttypmod AS typmod
       FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = $1::pg_catalog.regclass AND a.attnum = $2`,
    [PROBE_TABLE, attnum]
  )
  expect(rows).toHaveLength(1)
  return rows[0]!
}

describe("І1, І3, І4: the apply runner reissues every model function", () => {
  it("a non-empty plan gives every function a new pg_proc tuple in the transaction of the column change and leaves the desired state unchanged", async () => {
    const v1 = await reissueModel(40)
    const v2 = await reissueModel(80)
    await withModelTarget(v1, async (url) => {
      const client = await superuserClient(new URL(url).pathname.slice(1))
      try {
        // Свідки належать своїм категоріям
        expect(await category(client)).toEqual(
          [
            {
              name: WITNESSES.app,
              lang: "plpgsql",
              trigger: false,
              schema: "public",
            },
            {
              name: WITNESSES.sql,
              lang: "sql",
              trigger: false,
              schema: "public",
            },
            {
              name: WITNESSES.command,
              lang: "plpgsql",
              trigger: false,
              schema: "public",
            },
            {
              name: WITNESSES.trigger,
              lang: "plpgsql",
              trigger: true,
              schema: "public",
            },
            {
              name: WITNESSES.platform,
              lang: expect.any(String),
              trigger: false,
              schema: "simetra",
            },
          ].sort((a, b) => (a.name < b.name ? -1 : 1))
        )
        const { rows: column } = await client.query<{ attnum: number }>(
          `SELECT attnum FROM pg_catalog.pg_attribute
            WHERE attrelid = $1::pg_catalog.regclass AND attname = 'note'`,
          [PROBE_TABLE]
        )
        expect(column).toHaveLength(1)
        const attnum = column[0]!.attnum
        const attributeBefore = await attributeRow(client, attnum)
        const before = await procs(client)
        const witnessesBefore = await witnessRows(client)

        // Межа плану — та, яку тест вважає своєю, і план непорожній
        const planned = await planOn(url, v2)
        expect(planned.status).toBe("planned")
        if (planned.status !== "planned") return
        expect(planned.artifact.scope.schemas).toEqual(SCHEMAS)
        expect(planned.artifact.steps.length).toBeGreaterThan(0)

        expect((await applyOn(url, v2)).status).toBe("committed")

        const attributeAfter = await attributeRow(client, attnum)
        // Крок справді змінив колонку в цій транзакції
        expect(attributeAfter.typmod).not.toBe(attributeBefore.typmod)
        expect(attributeAfter.xmin).not.toBe(attributeBefore.xmin)
        const after = await procs(client)
        const expected = await expectedSet(client, v2)
        expect(expected.length).toBeGreaterThan(0)
        expect(expected).toEqual(
          expect.arrayContaining(Object.values(WITNESSES))
        )

        // І1: змінені кортежі — рівно очікуваний набір; кожен той самий oid
        const reissued = [...after.values()]
          .filter((r) => before.get(r.name)?.xmin !== r.xmin)
          .map((r) => r.name)
          .sort()
        expect(reissued).toEqual(expected)
        for (const name of expected)
          expect(after.get(name)!.oid).toBe(before.get(name)!.oid)
        // Доповнення — рівно агрегати й члени розширень, і агрегат
        // застосунку справді в ньому
        const kept = [...after.values()].filter(
          (r) => !expected.includes(r.name)
        )
        expect(kept.filter((r) => !r.aggregate && !r.extension)).toEqual([])
        expect(kept.map((r) => r.name)).toContain(AGGREGATE)
        expect(kept.every((r) => before.get(r.name)?.xmin === r.xmin)).toBe(
          true
        )

        // Свідки: те саме визначення, гранти, налаштування й власник — тож
        // новий кортеж не прийшов від кроку двигуна чи середовища
        expect(await witnessRows(client)).toEqual(witnessesBefore)

        // І3: кожен новий кортеж — у транзакції зміни колонки
        expect(
          expected.filter(
            (name) => after.get(name)!.xmin !== attributeAfter.xmin
          )
        ).toEqual([])
      } finally {
        await client.end()
      }

      // І4: перевидання не змінило бажаного стану
      expect((await planOn(url, v2)).status).toBe("unchanged")
    })
  })
})
