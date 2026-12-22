import { randomBytes } from "node:crypto"
import { withDatabaseName } from "@supabase/pg-delta"
import pg from "pg"
import {
  buildRuntimeCatalog,
  canonicalSnapshot,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import { PLATFORM_ROLES, quoteIdent } from "simetra/model"
import {
  buildPlan,
  ensurePostgresCluster,
  executePlan,
  type PlanArtifact,
  type PostgresClusterSet,
} from "simetra/schema"
import { createCommandRuntime, fromPgPool, readRoleOf } from "simetra/server"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  dropTaggedCluster,
  loginUrl,
  migrateBetterAuth,
  policyDomain,
  profileLayer,
  roleUrl,
  runtimeValuesLayer,
  setTestPasswords,
  taggedClusterSet,
  testRoleName,
  testSuperuserUrl,
  uuid,
  type Layer,
} from "../../../simetra/test/support"
import { acceptDebt } from "../../../simetra/src/compiler/__tests__/helpers"
import { pinnedSettingsClause } from "../../../simetra/src/compiler/sql/head-settings"
import { createApplyDatabase, createPgDeltaEngine } from "../schema-engine"
import { dropRoles, seedMarker, withRuntimeLogin } from "./support/db"

/**
 * Порядок збирання з документа шаблону `docs/external-writer.md` (спека П2М
 * «сумісність хоста» §3, ADR-0160) на профілі `postgres`: `roles` → скрипт
 * оператора (`CREATE ROLE … LOGIN` + `GRANT CONNECT`) → `plan`/`apply` → хост
 * стартує → другий `plan` порожній. DB-рівень, бо `PUBLIC`-`CONNECT`, ACL
 * таблиці й відкликання ручного гранту вирішує сервер. Гола ціль із `roles`
 * набору (тегований кластер), а не копія: копія бази в тому самому кластері
 * відкрита `PUBLIC` і не підтримується (Р-Б23-7), тож тест її не відтворює.
 * Міграція Better Auth — лише передумова цілі (як у `plan.postgres`), не
 * предмет тесту. Групової ролі немає: логін зовнішнього письменника — одна
 * роль із прямим грантом на таблицю.
 */
const set: PostgresClusterSet = taggedClusterSet("extwr")
const superuserUrl = testSuperuserUrl()
const engine = createPgDeltaEngine()
const dbs = {
  reader: createApplyDatabase({ readOnly: true }),
  scratch: createApplyDatabase({ readOnly: false }),
}
const writerPort = createApplyDatabase({ readOnly: false })
const targetDb = (): string => withDatabaseName(superuserUrl, set.database)
const target = () => ({ url: roleUrl(set, set.owner) })

// Логіни зовнішнього письменника й чужого: поза набором, тож їх прибирає тест
const WRITER = testRoleName("extwr_writer")
const STRANGER = testRoleName("extwr_stranger")
const WRITER_PASSWORD = randomBytes(12).toString("hex")
const STRANGER_PASSWORD = randomBytes(12).toString("hex")
const loginTo = (name: string, password: string): string =>
  loginUrl(targetDb(), name, password)

const TABLE_FILE = "custom-tables/ExternalFeed/ExternalFeed.meta.json"
const TABLE = "public.external_feed"
const SEQUENCE = "public.external_feed_no"

/** Таблиця, у яку пише зовнішній процес: `CustomTable` без стандартних реквізитів. */
const feedLayer = (): Layer => ({
  [TABLE_FILE]: {
    id: uuid(69401),
    kind: "CustomTable",
    name: "ExternalFeed",
    physicalName: "external_feed",
    kindLabel: "external_feed",
    scope: "none",
    columns: [
      {
        id: uuid(69402),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
      },
      {
        id: uuid(69403),
        name: "payload",
        physicalName: "payload",
        type: "Text",
        notNull: true,
      },
      {
        id: uuid(69404),
        name: "no",
        physicalName: "no",
        type: "Integer",
        notNull: true,
        default: `nextval('${SEQUENCE}'::regclass)`,
      },
    ],
    primaryKey: { columns: ["id"] },
  },
  // Таблиця під RLS, яку письменник читає дослівними політиками
  "custom-tables/BridgeDocs/BridgeDocs.meta.json": {
    id: uuid(69411),
    kind: "CustomTable",
    name: "BridgeDocs",
    physicalName: "bridge_docs",
    kindLabel: "bridge_docs",
    scope: "none",
    rowLevelSecurity: "enabled",
    columns: [
      {
        id: uuid(69412),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
      },
      {
        id: uuid(69413),
        name: "ownerId",
        physicalName: "owner_id",
        type: "UUID",
        notNull: true,
      },
    ],
    primaryKey: { columns: ["id"] },
  },
})

/** У закритій схемі: письменник має `EXECUTE`, але назвати її не може. */
const POLICY_FN = "sets.bridge_doc_ids"
/** Об'єкти, права на які дає одна з двох дверей ADR-0160. */
const objectsSql = (role: string) => `
CREATE SEQUENCE ${SEQUENCE};
CREATE VIEW public.feed_view WITH (security_invoker = true) AS SELECT id, payload FROM ${TABLE};
CREATE FUNCTION public.feed_size() RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT count(*) FROM ${TABLE} $$;
REVOKE EXECUTE ON FUNCTION public.feed_size() FROM PUBLIC;
CREATE FUNCTION ${POLICY_FN}() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT d.id FROM public.bridge_docs d WHERE d.owner_id = (SELECT simetra.current_user_id()) $$;
CREATE POLICY bridge_read ON public.bridge_docs FOR SELECT TO ${role} USING (id IN (SELECT ${POLICY_FN}()));
CREATE POLICY bridge_own ON public.bridge_docs FOR DELETE TO ${role} USING (owner_id = (SELECT simetra.current_user_id()));
GRANT SELECT, INSERT ON TABLE ${TABLE} TO ${role};
GRANT SELECT ON TABLE public.feed_view TO ${role};
GRANT SELECT, DELETE ON TABLE public.bridge_docs TO ${role};
GRANT USAGE ON SEQUENCE ${SEQUENCE} TO ${role};
GRANT EXECUTE ON FUNCTION public.feed_size() TO ${role};
GRANT USAGE ON SCHEMA public TO ${role};
`

/**
 * Оголошення в `sql/`: поіменний грант логіну на об'єкти застосунку — не борг
 * (ADR-0160), тож перелік боргу називає самі об'єкти, а грантів логіну в
 * ньому немає: зайвий чи забутий запис — помилка компіляції. `CONNECT` сюди
 * не йде — його відмовляє компілятор, це операція оператора.
 */
async function modelOf(): Promise<CompiledModel> {
  const files = policyDomain(runtimeValuesLayer(), profileLayer(), feedLayer())
  files.set("sql/public/external-writer.sql", objectsSql(quoteIdent(WRITER)))
  const accepted = await acceptDebt(files)
  // Самі гранти логіну ратчет не приймав: інакше тест не бачив би боргу
  expect(accepted.get("sql-debt.json")).not.toContain(WRITER)
  const result = await compile(accepted)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  expect(result.model!.objects.some((o) => o.kind === "CustomTable")).toBe(true)
  return result.model!
}

async function admin<T>(
  url: string,
  fn: (c: pg.Client) => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

const roles = async () => {
  const result = await ensurePostgresCluster(
    writerPort,
    {
      maintenance: { url: withDatabaseName(superuserUrl, "postgres") },
      target: { url: targetDb() },
      template: { url: withDatabaseName(superuserUrl, set.template) },
    },
    set
  )
  if (!result.ok)
    throw new Error(`roles refused: ${result.error.map((d) => d.code)}`)
}

const planOf = async (model: CompiledModel) =>
  buildPlan(
    engine,
    dbs,
    model,
    // Шаблон набору, а не `simetra_template` стека (як у `plan.postgres`)
    { target: target(), shadowTemplate: set.template },
    []
  )

async function plannedArtifact(model: CompiledModel): Promise<PlanArtifact> {
  const outcome = await planOf(model)
  if (outcome.status !== "planned")
    throw new Error(
      `${outcome.status}: ${outcome.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => `${d.code} ${d.message}`)
        .join("; ")}`
    )
  return outcome.artifact
}

async function applied(model: CompiledModel, artifact: PlanArtifact) {
  const result = await executePlan(writerPort, target(), artifact, {
    mode: "apply",
    planHash: artifact.planHash,
    allow: artifact.requiredPermissions,
    snapshot: canonicalSnapshot(model),
    runtimeCatalog: buildRuntimeCatalog(model),
  })
  expect(result.status).toBe("committed")
}

/** Коди SQLSTATE відмови входу: `42501` — немає `CONNECT`, не пароль. */
async function connectFailure(url: string): Promise<string | undefined> {
  const client = new pg.Client({ connectionString: url })
  client.on("error", () => {})
  try {
    await client.connect()
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  } finally {
    await client.end().catch(() => undefined)
  }
}

let model: CompiledModel
let firstPlanSql = ""

beforeAll(async () => {
  await roles()
  await setTestPasswords(set)
  // Передумова цілі, не предмет тесту: таблиця ідентичності для тригера провізії
  await migrateBetterAuth(roleUrl(set, set.auth))
  await roles()

  // Скрипт оператора з документа: два оператори від суперкористувача після
  // `roles`. Пароль — лише для `pg_hba` стека
  await admin(withDatabaseName(superuserUrl, "postgres"), async (c) => {
    await c.query(
      `CREATE ROLE ${quoteIdent(WRITER)} LOGIN PASSWORD '${WRITER_PASSWORD}'`
    )
    await c.query(
      `CREATE ROLE ${quoteIdent(STRANGER)} LOGIN PASSWORD '${STRANGER_PASSWORD}'`
    )
    await c.query(
      `GRANT CONNECT ON DATABASE ${quoteIdent(set.database)} TO ${quoteIdent(WRITER)}`
    )
  })

  model = await modelOf()
  const artifact = await plannedArtifact(model)
  firstPlanSql = artifact.steps.map((s) => s.sql).join("\n")
  await applied(model, artifact)
}, 120_000)

afterAll(async () => {
  try {
    await dropTaggedCluster(set)
  } finally {
    await dropRoles(WRITER, STRANGER)
  }
})

describe("external writer: the build order of the template document", () => {
  it("builds roles, operator script, plan and apply; the host starts; the next plan is empty", async () => {
    expect(firstPlanSql).toContain(`GRANT`)

    // Грант оголошення діє: письменник пише в таблицю, але не видаляє з неї
    await admin(loginTo(WRITER, WRITER_PASSWORD), async (c) => {
      await c.query(
        `INSERT INTO ${TABLE} (id, payload) VALUES (gen_random_uuid(), 'one')`
      )
      await expect(c.query(`DELETE FROM ${TABLE}`)).rejects.toMatchObject({
        code: "42501",
      })
    })

    // Хост стартує на цій цілі: логін рантайму з ролями платформи
    const owner = new pg.Client({ connectionString: roleUrl(set, set.owner) })
    await owner.connect()
    try {
      await seedMarker(owner, buildRuntimeCatalog(model))
    } finally {
      await owner.end()
    }
    await withRuntimeLogin(
      targetDb(),
      [PLATFORM_ROLES.command, readRoleOf()!],
      async (url) => {
        const pool = new pg.Pool({ connectionString: url })
        try {
          const runtime = await createCommandRuntime({
            database: fromPgPool(pool),
            catalog: buildRuntimeCatalog(model),
          })
          expect(runtime).toBeDefined()
        } finally {
          await pool.end()
        }
      }
    )

    // Другий план порожній: оголошення і гранти збігаються
    const next = await planOf(model)
    expect(next.status).toBe("unchanged")
  })

  it("the login uses exactly the declared and the derived rights", async () => {
    await admin(loginTo(WRITER, WRITER_PASSWORD), async (c) => {
      // Оголошене: послідовність колонки, подання, функція
      await c.query(
        `INSERT INTO ${TABLE} (id, payload) VALUES (gen_random_uuid(), 'seq')`
      )
      await c.query("SELECT id FROM public.feed_view")
      await c.query("SELECT public.feed_size()")
      await expect(
        c.query(`SELECT setval('${SEQUENCE}', 100)`)
      ).rejects.toMatchObject({ code: "42501" })
      await expect(
        c.query("CREATE TABLE public.foreign_table (id int)")
      ).rejects.toMatchObject({ code: "42501" })

      // Виведене: політика кличе функцію політики й `current_user_id()`; без
      // claims рядків немає, але й відмови `42501` теж. Прямий виклик функції
      // політики — відмова: схема закрита
      expect((await c.query("SELECT id FROM public.bridge_docs")).rows).toEqual(
        []
      )
      await expect(c.query(`SELECT ${POLICY_FN}()`)).rejects.toMatchObject({
        code: "42501",
      })
      await c.query("DELETE FROM public.bridge_docs")
    })

    // Решта схеми платформи закрита: каталог, а не перелік у тесті
    const open = await admin(targetDb(), (c) =>
      c.query<{ name: string }>(
        `SELECT p.proname AS name FROM pg_proc p
         WHERE p.pronamespace = 'simetra'::regnamespace
           AND has_function_privilege($1, p.oid, 'EXECUTE')
         UNION ALL
         SELECT c.relname FROM pg_class c
         WHERE c.relnamespace = 'simetra'::regnamespace
           AND c.relkind IN ('r', 'p', 'v', 'm')
           AND has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE')`,
        [WRITER]
      )
    )
    expect(open.rows).toEqual([{ name: "current_user_id" }])
  })

  it("a manual grant outside the project is revoked by the next plan, the declared grant stays", async () => {
    await admin(targetDb(), (c) =>
      c.query(`GRANT DELETE ON TABLE ${TABLE} TO ${quoteIdent(WRITER)}`)
    )
    const artifact = await plannedArtifact(model)
    const revoke = artifact.steps
      .map((s) => s.sql)
      .filter((sql) => /REVOKE/i.test(sql))
    // Двигун відкликає все, що логін має на таблиці, і повертає грант оголошення
    expect(revoke.join("\n")).toContain(quoteIdent(WRITER))
    expect(revoke.join("\n")).toContain('"public"."external_feed"')
    await applied(model, artifact)

    await admin(loginTo(WRITER, WRITER_PASSWORD), async (c) => {
      await expect(c.query(`DELETE FROM ${TABLE}`)).rejects.toMatchObject({
        code: "42501",
      })
      // Позитивний контроль: грант оголошення не відкликано. Рядок свій —
      // тест не залежить від рядків сусіднього
      await c.query(
        `INSERT INTO ${TABLE} (id, payload) VALUES (gen_random_uuid(), 'after-revoke')`
      )
      const rows = await c.query(
        `SELECT payload FROM ${TABLE} WHERE payload = 'after-revoke'`
      )
      expect(rows.rows).toEqual([{ payload: "after-revoke" }])
    })
  })

  it("a login without the CONNECT grant does not enter: roles closed PUBLIC", async () => {
    // Чужий логін створено тим самим скриптом, але без гранту `CONNECT`
    expect(await connectFailure(loginTo(STRANGER, STRANGER_PASSWORD))).toBe(
      "42501"
    )
    // Той самий шлях входу пускає письменника: відмова — не пароль і не хост
    expect(
      await connectFailure(loginTo(WRITER, WRITER_PASSWORD))
    ).toBeUndefined()
  })
})
