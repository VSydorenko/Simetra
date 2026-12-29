import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  canonicalSnapshot,
  compile,
  FUNCTION_CLASSES,
  identityKey,
  type CompiledModel,
  type SqlUnit,
} from "simetra/compiler"
import { COMMAND_SETTING, PLATFORM_ROLES } from "simetra/model"
import {
  executePlan,
  renderApplyState,
  renderDesiredState,
  type PlanArtifact,
} from "simetra/schema"
import { createApplyDatabase } from "../schema-engine"
import { readSetupStatement } from "../../../simetra/src/server/db-transaction"
import { type ClaimsText } from "../../../simetra/src/server/transaction"
import {
  TASK_HOURS_FILE,
  TASK_WRITER_ID,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  REPORT_LINES_TABLE,
  REPORT_WRITER_ID,
  postingK3Layer,
  reportNoteBlock,
} from "../../../simetra/src/compiler/__tests__/fixtures/posting-k3"
import {
  acceptDebt,
  adminRoles,
  claimsFor,
  commandCoreLayer,
  GAUGE_FILE,
  GAUGE_TABLE,
  GAUGE_WRITER_ID,
  policyDomain,
  profileLayer,
  readQueryLayer,
  refAttribute,
  runtimeValuesLayer,
  setLocalSetting,
  superuserClient,
  uuid,
  withSql,
  writeRoles,
  type Layer,
} from "../../../simetra/test/support"
import {
  applyOn,
  asSuperuser,
  heldResource,
  ownerLoginOf,
  planOn,
  query,
  seedRuntimeActor,
  withIdentityTarget,
  withModelTarget,
  type RuntimeActor,
} from "./support/db"
import {
  apply,
  inTarget,
  NEUTRAL,
  options,
  OWNER,
  planFor,
  STRANGER,
  TABLE_T,
  useFunctionChecks,
} from "../schema-engine/__tests__/function-checks.support"

/**
 * Перевидання функцій раннером деплою (спека промоції §7.2): після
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
 * `pg_attribute`, але не текст жодної функції — план без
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
async function functionFacts(
  client: pg.Client,
  signatures: readonly string[]
): Promise<Record<string, WitnessRow>> {
  const out: Record<string, WitnessRow> = {}
  for (const sig of signatures) {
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

const witnessRows = (client: pg.Client) =>
  functionFacts(client, Object.values(WITNESSES))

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

describe("the apply runner reissues every model function", () => {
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

        // Усі функції фікстури роль застосування може перевидати
        const applied = await applyOn(url, v2)
        expect(applied).toMatchObject({ status: "committed" })
        expect(
          applied.diagnostics.filter(
            (d) => d.code === "apply.function-reissue-skipped"
          )
        ).toEqual([])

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

        // Змінені кортежі — рівно очікуваний набір; кожен той самий oid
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

        // Кожен новий кортеж — у транзакції зміни колонки
        expect(
          expected.filter(
            (name) => after.get(name)!.xmin !== attributeAfter.xmin
          )
        ).toEqual([])
      } finally {
        await client.end()
      }

      // Перевидання не змінило бажаного стану
      expect((await planOn(url, v2)).status).toBe("unchanged")
    })
  }, 180_000)
})

/**
 * Вартова матриця теплої сесії (спека промоції §7.2): сесія пулу, що вже
 * виконала функцію моделі до деплою, після нього пише так само, як свіжа.
 * Кожна клітинка — справжнє застосування зміни моделі, що не чіпає цільової
 * функції (каталог і кроки плану це доводять). DB, бо кеш планів plpgsql
 * живе лише в бекенді справжнього Postgres. Сценарій кумулятивний: одна ціль,
 * кожна клітинка додає свою зміну до вже застосованих. Тепла сесія пише між
 * `planOn` і застосуванням: виклик, зроблений до `planOn`, втрачає кешовані
 * плани ще під час планування, і клітинка вже нічого не доводила б.
 *
 * Вартові клітинки — червоніють від «вимкнути фазу»:
 * - власна функція застосунку з `(NULL::<t>).*` × зсув колонок — сторож
 *   зсуву: план цього оператора таблиці не містить, і `ALTER` його не скидає;
 * - `post_movements` × typmod ресурсу й виміру — сторож typmod: присвоєння
 *   поля рядка-шаблону лишається з typmod колонки до зміни.
 *
 * Регресійні клітинки — БЕЗ вимоги червоніти (рішення архітекторки 09.12):
 * - команда довідника × typmod: `jsonb_populate_record` у змінну типу
 *   таблиці на PG17 бере новий typmod після закоміченого
 *   `ALTER COLUMN TYPE`, тож у ядра `save` застарілого typmod немає;
 * - `post_movements` × зсув після того, як документ перестав писати у
 *   спільний регістр: шаблон проведення `SELECT n.* … FROM <регістр> n WHERE false`
 *   читає саму таблицю, тож її `ALTER` сам скидає кешований план.
 *
 * Зміна typmod у всіх клітинках — ширша точність `numeric` з тим самим
 * масштабом. Зміну масштабу (план: «30,8 → 32,10») планувальник відмовляє:
 * сторож типу приймає для `numeric` лише ширшу точність без зміни масштабу
 * (`isLossless`, `packages/simetra/src/schema/apply/type-guard.ts`); це
 * найближча прийнята зміна.
 *
 * - Команда довідника × зсув недосяжна через деплой: кожна зміна набору чи
 *   порядку колонок, які ядро віддає, міняє текст `<t>_save` (оракул
 *   `packages/simetra/src/compiler/__tests__/catalog-save-reissue-oracle.test.ts`).
 *   Виняток — колонка пошуку: текст лишається, і функцію перевидає лише
 *   раннер. Клітинка «another search column» регресійна: вона зелена й без
 *   фази.
 */

const NOW = "2031-02-03T04:05:06+00:00"
const SHIFT_FILE = "custom-tables/ReissueShift/ReissueShift.meta.json"
const MEMO_FILE = "documents/Memo/Memo.meta.json"
const TURNOVER_FILE =
  "accumulation-registers/TaskTurnover/TaskTurnover.meta.json"

/** Цільові функції клітинок — літерали сигнатур. */
const TARGETS = {
  shiftPut: "public.reissue_shift_put(uuid,text,text)",
  gaugeSave: "public.gauge_save(jsonb,bigint,jsonb)",
  postMovements: "public.task_report_post_movements(uuid)",
  post: "public.task_report_post(uuid,bigint)",
} as const

/** Стан моделі матриці: кожна клітинка змінює одне поле. */
interface Variant {
  /** Колонка `alpha` таблиці `reissue_shift` — перед `beta` і `gamma`. */
  alpha: boolean
  amountPrecision: number
  /** `Code` міняє колонку пошуку довідника: `description_search` → `code_search`. */
  presentation: "Description" | "Code"
  hoursPrecision: number
  gradePrecision: number
  /** `Memo` — другий реєстратор `TaskHours`: колонка `rec_memo` посеред таблиці рухів. */
  memoRecords: boolean
}

const V1: Variant = {
  alpha: true,
  amountPrecision: 30,
  presentation: "Description",
  hoursPrecision: 10,
  gradePrecision: 10,
  memoRecords: true,
}

/**
 * Власна функція застосунку: рядок-шаблон з `(NULL::<t>).*`, поля — за
 * іменем, у таблицю — через змінну типу таблиці (позиційно). Тип таблиці в
 * плані оператора є, самої таблиці — ні.
 */
const SHIFT_SQL =
  "CREATE FUNCTION public.reissue_shift_put(p_key uuid, p_beta text, p_gamma text) RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ DECLARE v_r record; v_t public.reissue_shift; BEGIN SELECT (NULL::public.reissue_shift).* INTO v_r; v_r.key := p_key; v_r.beta := p_beta; v_r.gamma := p_gamma; v_t := v_r; INSERT INTO public.reissue_shift (key, beta, gamma) VALUES (v_t.key, v_t.beta, v_t.gamma); END $$;"

/** Рухи `Memo` у `TaskHours` запитом: проведення `Memo` тест не викликає. */
const MEMO_BLOCK = `-- @movements TaskHours
SELECT d.date, 'Receipt', NULL::uuid, NULL::numeric, 1::numeric
FROM public.memo d
WHERE d.id = p_document_id
ORDER BY 1
-- @end
`

const ref = (kind: string, name: string) => ({ kind, name })
const text = (id: number, name: string) => ({
  id: uuid(id),
  name,
  physicalName: name,
  type: "Text",
  notNull: false,
})
const numeric = (id: number, name: string, precision: number) => ({
  id: uuid(id),
  name,
  physicalName: name,
  type: "Numeric",
  precision,
  scale: 2,
})

/** Шари матриці поверх фікстур `Gauge` і проведення. */
function matrixLayer(v: Variant): Layer {
  return {
    [SHIFT_FILE]: {
      id: uuid(67910),
      kind: "CustomTable",
      name: "ReissueShift",
      physicalName: "reissue_shift",
      scope: "none",
      columns: [
        {
          id: uuid(67911),
          name: "key",
          physicalName: "key",
          type: "UUID",
          notNull: true,
        },
        ...(v.alpha ? [text(67912, "alpha")] : []),
        text(67913, "beta"),
        text(67914, "gamma"),
      ],
    },
    // Оборот проведення бере ту саму `spent`, що й `TaskHours.hours`: ширший ресурс
    // у кожному стані, щоб відмовляла лише клітинка, а не оборот
    [TURNOVER_FILE]: { resources: [numeric(9821, "hours", 14)] },
    [TASK_HOURS_FILE]: {
      recorderTypes: [
        ...(v.memoRecords ? [ref("Document", "Memo")] : []),
        ref("Document", "TaskReport"),
      ],
      dimensions: [
        refAttribute(6531, "region", "region_id", ref("Catalog", "Region")),
        numeric(9815, "grade", v.gradePrecision),
      ],
      resources: [numeric(6532, "hours", v.hoursPrecision)],
    },
    ...(v.memoRecords
      ? {
          [MEMO_FILE]: {
            registerMovements: [ref("AccumulationRegister", "TaskHours")],
            posting: { movements: [] },
          },
        }
      : {}),
  }
}

async function matrixModel(v: Variant): Promise<CompiledModel> {
  const values = runtimeValuesLayer()
  const gauge = values[GAUGE_FILE] as { attributes: { name: string }[] }
  const note = reportNoteBlock()
  const files = withSql(
    policyDomain(
      writeRoles(),
      commandCoreLayer(),
      {
        ...values,
        [GAUGE_FILE]: {
          ...gauge,
          mainPresentation: v.presentation,
          attributes: gauge.attributes.map((a) =>
            a.name === "amount" ? { ...a, precision: v.amountPrecision } : a
          ),
        },
      },
      postingK3Layer(),
      note.layer,
      matrixLayer(v),
      profileLayer()
    ),
    note,
    {
      layer: {},
      sql: {
        "sql/public/reissue-shift.sql": SHIFT_SQL,
        ...(v.memoRecords ? { "documents/Memo/Memo.sql": MEMO_BLOCK } : {}),
      },
    }
  )
  const result = await compile(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

/**
 * Кроки плану, чиї `produced`, `consumed` чи `destroyed` називають функцію
 * `sig` (схема й ім'я; перевантаження теж рахуються).
 */
function stepsNaming(artifact: PlanArtifact, sig: string): string[] {
  const schema = sig.slice(0, sig.indexOf("."))
  const name = sig.slice(sig.indexOf(".") + 1, sig.indexOf("("))
  return artifact.steps
    .filter((step) =>
      [...step.produced, ...step.consumed, ...step.destroyed].some(
        (r) =>
          r.schema === schema &&
          (r.name === name || r.name.startsWith(`${name}(`))
      )
    )
    .map((step) => step.id)
}

/** Застосування саме того артефакту, який тест перевірив. */
function applyPlanned(
  url: string,
  model: CompiledModel,
  artifact: PlanArtifact
) {
  return executePlan(
    createApplyDatabase({ readOnly: false }),
    { url: ownerLoginOf(url) },
    artifact,
    {
      mode: "apply",
      planHash: artifact.planHash,
      allow: artifact.requiredPermissions,
      snapshot: canonicalSnapshot(model),
      runtimeCatalog: buildRuntimeCatalog(model),
    }
  )
}

interface MatrixEnv {
  url: string
  /** Спостерігач каталогу й записаних рядків — суперкористувач стека. */
  observer: pg.Client
  owner: pg.Client
  /** Тепла сесія: одне з'єднання на весь сценарій. */
  warm: pg.Client
  actor: RuntimeActor
  region: string
  /** План v0→v1: позитивний контроль збігача кроків. */
  control: PlanArtifact
  state: Variant
}

const databaseOf = (url: string) =>
  decodeURIComponent(new URL(url).pathname.slice(1))

const matrix = heldResource<MatrixEnv>(async (use) => {
  await withIdentityTarget(async (url) => {
    const model = await matrixModel(V1)
    const planned = await planOn(url, model)
    if (planned.status !== "planned")
      throw new Error(`v1 did not plan: ${planned.status}`)
    const applied = await applyPlanned(url, model, planned.artifact)
    if (applied.status !== "committed")
      throw new Error(`v1 did not apply: ${applied.status}`)
    const owner = new pg.Client({ connectionString: url })
    await owner.connect()
    try {
      const observer = await superuserClient(databaseOf(url))
      try {
        const actor = await seedRuntimeActor(owner, [
          GAUGE_WRITER_ID,
          REPORT_WRITER_ID,
          TASK_WRITER_ID,
        ])
        const region = randomUUID()
        await owner.query(
          "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
          [region, actor.org]
        )
        const warm = new pg.Client({ connectionString: url })
        await warm.connect()
        try {
          await use({
            url,
            observer,
            owner,
            warm,
            actor,
            region,
            control: planned.artifact,
            state: V1,
          })
        } finally {
          await warm.end()
        }
      } finally {
        await observer.end()
      }
    } finally {
      await owner.end()
    }
  })
})

/**
 * Застосування зміни `change` поверх стану цілі. Передумова каталожна: у
 * цільових функцій до й після незмінні oid, текст, гранти, налаштування й
 * власник, і жоден крок плану на них не посилається — а той самий збігач
 * знаходить кожну в плані v0→v1. `warmUp` іде між планом і застосуванням:
 * план (копія, доказ, тіні) лише передує деплою, як у справжньому циклі
 * `plan` → `apply`, і тепла сесія мусить бути теплою саме на старті
 * застосування.
 */
async function deploy(
  env: MatrixEnv,
  change: Partial<Variant>,
  targets: readonly string[],
  warmUp: () => Promise<void>
): Promise<void> {
  const next = { ...env.state, ...change }
  const model = await matrixModel(next)
  const before = await functionFacts(env.observer, targets)
  const planned = await planOn(env.url, model)
  if (planned.status !== "planned")
    throw new Error(
      `${planned.status}: ${planned.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => `${d.code} ${d.message}`)
        .join("; ")}`
    )
  expect(planned.artifact.steps.length).toBeGreaterThan(0)
  for (const sig of targets) {
    expect(stepsNaming(env.control, sig)).not.toEqual([])
    expect(stepsNaming(planned.artifact, sig)).toEqual([])
  }
  await warmUp()
  const applied = await applyPlanned(env.url, model, planned.artifact)
  expect({
    status: applied.status,
    errors: applied.diagnostics.filter((d) => d.severity === "error"),
  }).toEqual({ status: "committed", errors: [] })
  env.state = next
  expect(await functionFacts(env.observer, targets)).toEqual(before)
}

/** Записані рядки або SQLSTATE відмови запису. */
type Written<R> = { row: R } | { error: string }

async function written<R>(
  write: () => Promise<unknown>,
  read: () => Promise<R>
): Promise<Written<R>> {
  try {
    await write()
  } catch (error) {
    if (error instanceof pg.DatabaseError) return { error: error.code ?? "" }
    throw error
  }
  return { row: await read() }
}

/** Оракул: свіжий `pg.Client`, відкритий після `COMMIT` застосування. */
async function withFresh<T>(
  url: string,
  fn: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

const backendPid = async (client: pg.Client) =>
  (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
    .rows[0]!.pid

/**
 * Одна команда в транзакції, як її веде T3: claims і роль команд
 * (`readSetupStatement`), контекст фази, виклик, `COMMIT`.
 */
async function command(
  client: pg.Client,
  user: string,
  context: { action: string; object: string; root: string },
  sql: string,
  params: unknown[]
): Promise<void> {
  await client.query("BEGIN")
  try {
    const setup = readSetupStatement(
      JSON.stringify(claimsFor("user", user)) as ClaimsText,
      15_000,
      16_000,
      PLATFORM_ROLES.command
    )
    await client.query(setup.text, [...setup.params])
    await setLocalSetting(client, COMMAND_SETTING, JSON.stringify(context))
    await client.query(sql, params)
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  }
}

describe("a warm pooled session writes after a deploy exactly like a fresh one", () => {
  let env: MatrixEnv

  beforeAll(async () => {
    env = await matrix.open()
  }, 240_000)
  afterAll(() => matrix.close(), 60_000)

  /**
   * Тепла сесія пише після плану й до застосування (рядок перевірено
   * спостерігачем — тож закомічено), `change` застосовується, той самий
   * бекенд і свіжа сесія пишуть той самий вхід. Свіжа — проти літерала,
   * тепла — проти свіжої.
   */
  async function cell<R>(options: {
    change: Partial<Variant>
    targets: readonly string[]
    before: { write: (client: pg.Client) => Promise<Written<R>>; row: R }
    after: (client: pg.Client) => Promise<Written<R>>
    expected: R
  }): Promise<void> {
    let pid = 0
    await deploy(env, options.change, options.targets, async () => {
      pid = await backendPid(env.warm)
      expect(await options.before.write(env.warm)).toEqual({
        row: options.before.row,
      })
    })
    expect(await backendPid(env.warm)).toBe(pid)
    const warm = await options.after(env.warm)
    const fresh = await withFresh(env.url, options.after)
    expect(fresh).toEqual({ row: options.expected })
    expect(warm).toEqual(fresh)
  }

  it("application's own function with (NULL::<t>).* after a column before the others is dropped", async () => {
    const put = (client: pg.Client) => {
      const key = randomUUID()
      return written(
        () =>
          client.query("SELECT public.reissue_shift_put($1, 'b', 'g')", [key]),
        async () =>
          (
            await env.observer.query(
              "SELECT beta, gamma FROM public.reissue_shift WHERE key = $1",
              [key]
            )
          ).rows
      )
    }
    await cell({
      change: { alpha: false },
      targets: [TARGETS.shiftPut],
      before: { write: put, row: [{ beta: "b", gamma: "g" }] },
      after: put,
      expected: [{ beta: "b", gamma: "g" }],
    })
  }, 240_000)

  // Регресійна клітинка: зелена й без фази (шапка розділу)
  it("regression: catalog command save after the precision of a numeric attribute grows", async () => {
    const save = (amount: string) => async (client: pg.Client) => {
      const id = randomUUID()
      await env.owner.query(
        `INSERT INTO public.${GAUGE_TABLE} (id, org_id) VALUES ($1, $2)`,
        [id, env.actor.org]
      )
      const { rows } = await env.owner.query<{ v: string }>(
        `SELECT version::text AS v FROM public.${GAUGE_TABLE} WHERE id = $1`,
        [id]
      )
      return written(
        () =>
          command(
            client,
            env.actor.user,
            { action: "update", object: GAUGE_TABLE, root: id },
            `SELECT public.${GAUGE_TABLE}_save($1::jsonb, $2::bigint, NULL::jsonb)`,
            [JSON.stringify({ id, amount }), rows[0]!.v]
          ),
        async () =>
          (
            await env.observer.query(
              `SELECT amount::text AS amount FROM public.${GAUGE_TABLE} WHERE id = $1`,
              [id]
            )
          ).rows
      )
    }
    // 22 цілі цифри: `numeric(32,10)` їх вміщає, `numeric(30,10)` — ні
    const big = "1234567890123456789012.5"
    await cell({
      change: { amountPrecision: 32 },
      targets: [TARGETS.gaugeSave],
      before: { write: save("1.5"), row: [{ amount: "1.5000000000" }] },
      after: save(big),
      expected: [{ amount: "1234567890123456789012.5000000000" }],
    })
  }, 240_000)

  // Регресійна клітинка: зелена й без фази (шапка розділу)
  it("regression: catalog command save after another search column replaces the old one", async () => {
    const save = async (client: pg.Client) => {
      const id = randomUUID()
      await env.owner.query(
        `INSERT INTO public.${GAUGE_TABLE} (id, org_id) VALUES ($1, $2)`,
        [id, env.actor.org]
      )
      const { rows } = await env.owner.query<{ v: string }>(
        `SELECT version::text AS v FROM public.${GAUGE_TABLE} WHERE id = $1`,
        [id]
      )
      return written(
        () =>
          command(
            client,
            env.actor.user,
            { action: "update", object: GAUGE_TABLE, root: id },
            `SELECT public.${GAUGE_TABLE}_save($1::jsonb, $2::bigint, NULL::jsonb)`,
            [JSON.stringify({ id, counter: 7 }), rows[0]!.v]
          ),
        async () =>
          (
            await env.observer.query(
              `SELECT counter::text AS counter, to_jsonb(g) ->> 'code_search' = lower(code) AS found
                 FROM public.${GAUGE_TABLE} g WHERE id = $1`,
              [id]
            )
          ).rows
      )
    }
    await cell<{ counter: string; found: boolean | null }[]>({
      change: { presentation: "Code" },
      targets: [TARGETS.gaugeSave],
      before: { write: save, row: [{ counter: "7", found: null }] },
      after: save,
      expected: [{ counter: "7", found: true }],
    })
  }, 240_000)

  /** Проведення звіту з одним рядком: рухи `TaskHours` цього реєстратора. */
  const post = (spent: string, grade: string) => async (client: pg.Client) => {
    const id = randomUUID()
    await env.owner.query(
      "INSERT INTO public.task_report (id, org_id, date) VALUES ($1, $2, $3)",
      [id, env.actor.org, NOW]
    )
    await env.owner.query(
      `INSERT INTO public.${REPORT_LINES_TABLE} (id, org_id, parent_id, line_number, spent, region_id, grade) VALUES ($1, $2, $3, 1, $4, $5, $6)`,
      [randomUUID(), env.actor.org, id, spent, env.region, grade]
    )
    const { rows } = await env.owner.query<{ v: string }>(
      "SELECT version::text AS v FROM public.task_report WHERE id = $1",
      [id]
    )
    return written(
      () =>
        command(
          client,
          env.actor.user,
          { action: "post", object: "task_report", root: id },
          "SELECT public.task_report_post($1::uuid, $2::bigint)",
          [id, rows[0]!.v]
        ),
      async () =>
        (
          await env.observer.query(
            `SELECT grade::text AS grade, hours::text AS hours,
                      movement_type, region_id = $2 AS own_region,
                      line_number, active, recorder_type,
                      rec_task_report = recorder_id AS own_recorder
                 FROM public.task_hours WHERE recorder_id = $1`,
            [id, env.region]
          )
        ).rows
    )
  }
  const movement = (grade: string, hours: string) => [
    {
      grade,
      hours,
      movement_type: "Receipt",
      own_region: true,
      line_number: 1,
      active: true,
      recorder_type: "task_report",
      own_recorder: true,
    },
  ]
  const POSTING = [TARGETS.postMovements, TARGETS.post]

  // `spent` — `numeric(12,4)`: 99999999.9999 округлюється до 100000000.00,
  // що виходить за `numeric(10,2)` і вміщається в `numeric(12,2)`
  it("post_movements after the precision of a register resource grows", async () => {
    await cell({
      change: { hoursPrecision: 12 },
      targets: POSTING,
      before: { write: post("1.5", "1.5"), row: movement("1.50", "1.50") },
      after: post("99999999.9999", "1.5"),
      expected: movement("1.50", "100000000.00"),
    })
  }, 240_000)

  it("post_movements after the precision of a register dimension grows", async () => {
    await cell({
      change: { gradePrecision: 12 },
      targets: POSTING,
      before: { write: post("1.5", "1.5"), row: movement("1.50", "1.50") },
      after: post("1.5", "99999999.9999"),
      expected: movement("100000000.00", "1.50"),
    })
  }, 240_000)

  // Регресійна клітинка: зелена й без фази (шапка розділу)
  it("regression: post_movements after another recorder of the shared register is dropped", async () => {
    await cell({
      change: { memoRecords: false },
      targets: POSTING,
      before: { write: post("2.5", "2.5"), row: movement("2.50", "2.50") },
      after: post("2.5", "2.5"),
      expected: movement("2.50", "2.50"),
    })
  }, 240_000)
})

/**
 * Проба в'юх (спека промоції §7.2): в'юха застосунку з `SELECT *` над таблицею
 * моделі зберігає розгорнутий список колонок, тож після зміни колонок моделі
 * її мусить замінити сам деплой. Генератори платформи `*` не пишуть, але
 * застосунок може. Тут доводиться поведінка двигуна на справжньому Postgres:
 * знята колонка посеред таблиці й нова колонка в кінці.
 */
const VIEW_FILE = "custom-tables/ReissueView/ReissueView.meta.json"
const VIEW_SQL = {
  "sql/public/reissue-view.sql":
    "CREATE VIEW public.reissue_view AS SELECT * FROM public.reissue_vtable;",
}

const viewLayer = (withAlpha: boolean, withDelta: boolean): Layer => ({
  [VIEW_FILE]: {
    id: uuid(67920),
    kind: "CustomTable",
    name: "ReissueView",
    physicalName: "reissue_vtable",
    scope: "none",
    columns: [
      {
        id: uuid(67921),
        name: "key",
        physicalName: "key",
        type: "UUID",
        notNull: true,
      },
      ...(withAlpha ? [text(67922, "alpha")] : []),
      text(67923, "beta"),
      text(67924, "gamma"),
      ...(withDelta ? [text(67925, "delta")] : []),
    ],
  },
})

async function viewModel(
  withAlpha: boolean,
  withDelta: boolean
): Promise<CompiledModel> {
  const files = withSql(
    policyDomain(
      readQueryLayer(),
      profileLayer(),
      commandCoreLayer(),
      adminRoles(),
      viewLayer(withAlpha, withDelta)
    ),
    { layer: {}, sql: VIEW_SQL }
  )
  const result = await compile(await acceptDebt(files))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

describe("an application view with SELECT * follows the table after a deploy", () => {
  it("the view lists the new column set and a warm session reads fresh values", async () => {
    const v1 = await viewModel(true, false)
    const v2 = await viewModel(false, true)
    await withModelTarget(v1, async (url) => {
      const observer = await superuserClient(databaseOf(url))
      const warm = new pg.Client({ connectionString: url })
      await warm.connect()
      try {
        const key = randomUUID()
        await observer.query(
          "INSERT INTO public.reissue_vtable (key, alpha, beta, gamma) VALUES ($1, 'a', 'b', 'g')",
          [key]
        )
        const read = (client: pg.Client) =>
          client.query<Record<string, string | null>>(
            "SELECT * FROM public.reissue_view WHERE key = $1",
            [key]
          )
        const viewdef = async () =>
          (
            await observer.query<{ def: string }>(
              "SELECT pg_catalog.pg_get_viewdef('public.reissue_view'::pg_catalog.regclass) AS def"
            )
          ).rows[0]!.def
        // Тепла сесія читає в'юху до застосування — на тому самому бекенді
        const pid = await backendPid(warm)
        const first = await read(warm)
        expect(first.rows).toEqual([{ key, alpha: "a", beta: "b", gamma: "g" }])
        const defBefore = await viewdef()
        expect(defBefore).toContain("alpha")
        expect(defBefore).not.toContain("delta")

        expect((await applyOn(url, v2)).status).toBe("committed")

        // `def` — нові колонки: `alpha` знято, `delta` додано
        const defAfter = await viewdef()
        expect(defAfter).not.toContain("alpha")
        expect(defAfter).toContain("delta")
        // Та сама тепла сесія бачить нові колонки зі свіжими значеннями
        expect(await backendPid(warm)).toBe(pid)
        const expected = [{ key, beta: "b", gamma: "g", delta: null }]
        expect((await read(warm)).rows).toEqual(expected)
        expect((await withFresh(url, read)).rows).toEqual(expected)
      } finally {
        await warm.end()
        await observer.end()
      }
      expect((await planOn(url, v2)).status).toBe("unchanged")
    })
  }, 240_000)
})

/**
 * Межа набору перевидання (спека промоції §7.2, «Перевидання функцій»):
 * функцію, яку роль застосування не може замінити, раннер не перевидає, а
 * називає попередженням із причиною, і застосування комітить. DB, бо
 * членство й `CREATE` на схему судить лише каталог справжнього Postgres.
 * План — без планувальника (його гейт власника відмовив би чужому власнику
 * ще під час плану), як у `function-checks.db.test.ts`.
 */
useFunctionChecks()

describe("reissue set: functions the apply role cannot re-issue", () => {
  it("skips a function of a foreign owner and one in a schema without CREATE, warns with names and reasons, and commits", async () => {
    const setup = `${TABLE_T};
      create function app.reissue_mine() returns int language sql as $$ select 1 $$;
      create function app.reissue_foreign() returns int language sql as $$ select 2 $$`
    // Суперкористувач: чужий власник і відкликаний `CREATE` ролі
    // застосування на власну схему — роль сама собі цього не зробить
    const superuser = `alter function app.reissue_foreign() owner to ${STRANGER};
      revoke create on schema simetra from ${OWNER}`
    const MINE = "app.reissue_mine()"
    const FOREIGN = "app.reissue_foreign()"
    const NO_CREATE = "simetra.applied_snapshot_hash()"
    await inTarget(
      setup,
      async (url) => {
        const xmins = async () =>
          new Map(
            (
              await query<{ name: string; xmin: string }>(
                asSuperuser(url),
                `select p.oid::regprocedure::text as name, p.xmin::text as xmin
                   from pg_proc p where p.oid = any(array[
                     '${MINE}'::regprocedure, '${FOREIGN}'::regprocedure,
                     '${NO_CREATE}'::regprocedure])`
              )
            ).map((r) => [r.name, r.xmin])
          )
        const before = await xmins()
        const outcome = await executePlan(
          apply,
          { url },
          await planFor(url, [NEUTRAL]),
          options
        )
        expect(outcome).toMatchObject({ status: "committed" })
        const warnings = outcome.diagnostics.filter(
          (d) => d.code === "apply.function-reissue-skipped"
        )
        expect(warnings).toHaveLength(1)
        expect(warnings[0]!.severity).toBe("warning")
        const functions = String(warnings[0]!.params.functions)
        expect(functions).toContain(`${FOREIGN} (owner)`)
        expect(functions).toContain(`${NO_CREATE} (schema-create)`)
        expect(functions).not.toContain(MINE)

        // Своя функція перевидана, пропущені — ні
        const after = await xmins()
        expect(after.get(MINE)).not.toBe(before.get(MINE))
        expect(after.get(FOREIGN)).toBe(before.get(FOREIGN))
        expect(after.get(NO_CREATE)).toBe(before.get(NO_CREATE))
      },
      superuser
    )
  }, 120_000)
})
