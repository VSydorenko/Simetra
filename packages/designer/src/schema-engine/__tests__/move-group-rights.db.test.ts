import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  type ReadQuery,
  type SessionClaims,
} from "simetra/model"
import {
  buildPlan,
  planFileName,
  serializePlan,
  type ApplyDatabase,
  type GroupTableDescription,
} from "simetra/schema"
import {
  createCommandRuntime,
  fromPgPool,
  readRoleOf,
  type CommandDatabase,
} from "simetra/server"
import {
  acceptDebt,
  customTable,
  languagesLayer,
  LANGUAGES_TABLE,
  ORG_ADMIN_ID,
  policyDomain,
  profileLayer,
  testRoleName,
  testSuperuserUrl,
  uuid,
  type Layer,
} from "../../../../simetra/test/support"
import { withCopyOf } from "../../__tests__/group-tool.support"
import {
  dropRoles,
  query,
  seedRuntimeActor,
  sessionOf,
  withIdentityTarget,
  withRuntimeLogin,
} from "../../__tests__/support/db"
import type { PlanData } from "../../tools/apply-tools"
import {
  ANON,
  codes,
  dbs,
  engine,
  errors,
  establish,
  plan,
  planned,
  USER,
  type Json,
} from "./build-plan.support"
import {
  applyGroup,
  cat,
  col,
  ct,
  idCol,
  moved,
  pass,
  planGroup,
  u,
} from "./move-group.support"
import {
  call,
  CLOSED,
  COLUMN,
  inProject,
  reads,
  write,
} from "./tool-project.support"

/**
 * Хто бачить стару колонку після справжнього переходу групи (спека промоції §5,
 * §8.3) і що далі роблять план, репетиція та застосування інструментами. Рівень
 * DB: гранти, `RLS`, номери й копії носіїв судить Postgres.
 */
const EXTERNAL = testRoleName("move_reader")
beforeAll(() => query(testSuperuserUrl(), `create role ${EXTERNAL} nologin`))
afterAll(() => dropRoles(EXTERNAL))

const COMMENT = cat("TaskComment")
const MARK = "leaked-old-value"

const adopted = (
  n: number,
  name: string,
  physicalName: string,
  columns: Json[],
  rest: Json = {}
) =>
  customTable(name, {
    id: uuid(n),
    physicalName,
    kindLabel: `${name.toLowerCase()}_kind`,
    scope: "none",
    rowLevelSecurity: "enabled",
    columns: [idCol(n * 10), ...columns],
    primaryKey: { name: `${physicalName}_pkey`, columns: ["id"] },
    ...rest,
  })
const kind = (n: number, name: string, physicalName: string, rest: Json) => ({
  id: uuid(n),
  kind: "Catalog",
  name,
  physicalName,
  kindLabel: `${name.toLowerCase()}_kind`,
  scope: "none",
  numbering: false,
  descriptionLength: 100,
  ...rest,
})
const text = (n: number, name: string, physicalName = name) =>
  col(n, name, physicalName, { type: "Text" })

/** Прийняті таблиці й види, якими вони стають. */
const OLD = {
  [ct("Notice")]: adopted(7601, "Notice", "notices", [
    col(7611, "org", "org_id", { type: "UUID", notNull: true }),
    text(7612, "title"),
    text(7613, "secret"),
    col(7614, "rev", "rev", { type: "BigInt", notNull: true }),
  ]),
  [ct("NoticeRow")]: adopted(
    7602,
    "NoticeRow",
    "notice_rows",
    [
      col(7621, "notice", "notice_id", { type: "UUID", notNull: true }),
      text(7622, "note"),
      text(7623, "secret"),
    ],
    {
      foreignKeys: [
        {
          name: "notice_rows_notice_fk",
          columns: ["notice"],
          references: {
            object: { kind: "CustomTable", name: "Notice" },
            columns: ["id"],
          },
        },
      ],
    }
  ),
  // Обмін назв: `sheet` і `paper` міняються місцями
  [ct("Paper")]: adopted(7603, "Paper", "paper", [
    col(7631, "published", "published", { type: "Boolean", notNull: true }),
  ]),
  [ct("Sheet")]: adopted(7604, "Sheet", "sheet", []),
}
const NEW = {
  [cat("Notice")]: kind(7601, "Notice", "notice", {
    scope: "org",
    attributes: [text(7612, "title")],
    tabularSections: [
      {
        id: uuid(7602),
        name: "lines",
        physicalName: "notice_lines",
        attributes: [text(7622, "note")],
      },
    ],
  }),
  [cat("Paper")]: kind(7603, "Paper", "sheet", {}),
  [cat("Sheet")]: kind(7604, "Sheet", "paper", { publicRead: "anon" }),
}
/** Дослівний SQL прийнятих таблиць: гранти старих читачів і стара політика. */
const OLD_SQL = {
  "custom-tables/Notice/Notice.sql": `GRANT SELECT ON public.notices TO ${USER}, ${ANON}, ${EXTERNAL};`,
  "custom-tables/Paper/Paper.sql": `CREATE POLICY paper_public_read ON public.paper FOR SELECT TO ${ANON} USING (published);`,
}

/** Прийняті коментарі: вид `TaskComment` з номером і копією носія — у другій групі. */
function withOldComments(files: Map<string, string>): Map<string, string> {
  const strip = (v: unknown): unknown =>
    Array.isArray(v)
      ? v
          .filter(
            (x) =>
              (x as Json | null)?.name !== "TaskComment" ||
              (x as Json).id !== undefined
          )
          .map(strip)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, strip(x)]))
        : v
  const out = new Map(
    [...files]
      .filter(
        ([path]) => path !== COMMENT && !/CountComment|count-comment/.test(path)
      )
      .map(([path, file]) => [
        path,
        path.endsWith(".json") ? JSON.stringify(strip(JSON.parse(file))) : file,
      ])
  )
  out.set(
    ct("TaskComment"),
    JSON.stringify({
      ...adopted(6050, "TaskComment", "comments", [
        col(7711, "org", "org_id", { type: "UUID", notNull: true }),
        col(7712, "task", "task_id", { type: "UUID" }),
        text(7713, "no"),
      ]),
      kindLabel: "task_comment",
    })
  )
  return out
}

const layers = (kinds: Layer, extra: Layer = {}) =>
  policyDomain(profileLayer(), kinds, extra)
async function modelOf(files: Map<string, string>): Promise<CompiledModel> {
  const result = await compile(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}
const withSql = (files: Map<string, string>, sql: Record<string, string>) =>
  new Map([...files, ...Object.entries(sql)])

const FIRST: GroupTableDescription[] = [
  moved(
    "notices",
    { id: "id", org_id: "org_id", version: "rev", title: "title" },
    {},
    "public"
  ),
  moved("notice_rows", { id: "id", note: "note" }, {}, "public"),
  moved("paper", { id: "id" }, {}, "public"),
  moved("sheet", { id: "id" }, {}, "public"),
]
const SECOND = [
  moved(
    "comments",
    { id: "id", org_id: "org_id", task_id: "task_id", code: "comments.no" },
    {},
    "public"
  ),
]

const DEFINER = "LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''"
/** Кожен об'єкт віддає старе значення повз гранти: ціле значення, зірка, закрита функція. */
const LEAKS = `CREATE FUNCTION public.notice_rows() RETURNS SETOF text ${DEFINER}
AS $$ SELECT pg_catalog.to_jsonb(n)::text FROM public.notice n $$;
REVOKE EXECUTE ON FUNCTION public.notice_rows() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.notice_rows() TO ${EXTERNAL};
CREATE VIEW public.notice_json AS SELECT DISTINCT pg_catalog.to_jsonb(n)::text AS x FROM public.notice n;
GRANT SELECT ON public.notice_json TO ${USER};
CREATE VIEW public.notice_star AS SELECT DISTINCT * FROM public.notice;
GRANT SELECT (simetra_old_secret) ON public.notice_star TO ${ANON};
CREATE FUNCTION public.notice_closed() RETURNS SETOF text ${DEFINER}
AS $$ SELECT pg_catalog.to_jsonb(n)::text FROM public.notice n $$;
REVOKE EXECUTE ON FUNCTION public.notice_closed() FROM PUBLIC;
CREATE MATERIALIZED VIEW public.notice_kept AS SELECT x FROM public.notice_closed() AS x;
GRANT SELECT ON public.notice_kept TO ${EXTERNAL};
CREATE FUNCTION public.notice_atomic() RETURNS SETOF text ${DEFINER}
BEGIN ATOMIC SELECT simetra_old_secret FROM public.notice; END;
REVOKE EXECUTE ON FUNCTION public.notice_atomic() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.notice_atomic() TO ${EXTERNAL};`
/** Без жодного гранту функцію кличе `PUBLIC`; закрите перевантаження її не закриває. */
const BARE = `CREATE FUNCTION public.notice_bare(x uuid) RETURNS SETOF text ${DEFINER}
AS $$ SELECT pg_catalog.to_jsonb(n)::text FROM public.notice n, pg_catalog.jsonb_each('{}'::jsonb) e $$;
CREATE FUNCTION public.notice_bare(x text) RETURNS SETOF text ${DEFINER}
AS $$ SELECT pg_catalog.to_jsonb(n)::text FROM public.notice n $$;
REVOKE EXECUTE ON FUNCTION public.notice_bare(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.notice_bare(uuid) FROM PUBLIC;`
/** Те саме право й форма, а старого значення немає; остання — без грантів. */
const HONEST = `CREATE FUNCTION public.notice_count() RETURNS bigint ${DEFINER}
AS $$ SELECT count(*) FROM public.notice WHERE EXISTS (SELECT * FROM public.notice_lines) $$;
REVOKE EXECUTE ON FUNCTION public.notice_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.notice_count() TO ${EXTERNAL};
CREATE VIEW public.notice_titles AS SELECT DISTINCT id, title FROM public.notice;
GRANT SELECT ON public.notice_titles TO ${USER}, ${ANON}, ${EXTERNAL};
CREATE VIEW public.notice_private AS SELECT DISTINCT pg_catalog.to_jsonb(n) AS x FROM public.notice n;`

/**
 * План без сторожа: права бажаної тіні на об'єкти `LEAKS` він бачить порожніми.
 * У `dependents` — що тінь каже про залежності від відкладених колонок.
 */
const unguarded = (target: string, dependents: unknown[]): ApplyDatabase => ({
  statement: (t, sql) => dbs.reader.statement(t, sql),
  transaction: (t, end, fn) =>
    dbs.reader.transaction(t, end, (tx) =>
      fn({
        extract: (...args) => tx.extract(...args),
        async query(sql, values) {
          const rows = await tx.query(sql, values)
          if (t.url === target) return rows as never
          dependents.push(
            ...rows.filter((r) => (r as { space?: unknown }).space)
          )
          return rows.map((row) => {
            const { rights } = row as { rights?: unknown }
            if (typeof rights !== "string") return row
            const all = JSON.parse(rights) as {
              rights: { ident: string; grantee: string }[]
            }
            return {
              ...row,
              rights: JSON.stringify({
                ...all,
                rights: all.rights.filter(
                  (r) =>
                    r.grantee === "=owner" ||
                    !/notice_(rows|json|star|kept|atomic)/.test(r.ident)
                ),
              }),
            }
          }) as never
        },
      })
    ),
})

/** Рядки, які віддає база оператором, — сирими: декодер зайве мовчки відкинув би. */
const recording = (
  inner: CommandDatabase,
  seen: string[]
): CommandDatabase => ({
  async connect() {
    const client = await inner.connect()
    return {
      async query(sql, params) {
        const result = await client.query(sql, params)
        seen.push(...result.rows.map((r) => JSON.stringify(r)))
        return result
      },
      release: (destroy) => client.release(destroy),
    }
  },
})

const NOTICE = { kind: "Catalog", name: "Notice" } as const

/** І1: картка, рядок ТЧ і відповідь команди — основним і запасним шляхом. */
async function answers(
  url: string,
  model: CompiledModel,
  session: SessionClaims,
  id: string
): Promise<void> {
  const catalog = buildRuntimeCatalog(model)
  const judge = async (path: string, roles: string[], readFallback: boolean) =>
    withRuntimeLogin(
      url,
      roles,
      async (login) => {
        const pool = new pg.Pool({ connectionString: login })
        const seen: string[] = []
        try {
          const rt = await createCommandRuntime({
            database: recording(fromPgPool(pool), seen),
            catalog,
            readFallback,
          })
          const clean = (what: string, wanted: string) => {
            const all = seen.join("\n")
            // Контроль: журнал справді має рядок цього читання
            expect(all, `${path} ${what}`).toContain(wanted)
            expect(all, `${path} ${what}`).not.toContain(MARK)
            expect(all, `${path} ${what}`).not.toContain("simetra_old")
            seen.length = 0
          }
          seen.length = 0
          for (const q of [
            { object: NOTICE, id, tabularSections: true },
            { object: NOTICE, tabularSection: "lines", owner: id },
          ] satisfies ReadQuery[]) {
            await rt.read(session, q)
            clean("read", "visible note")
          }
          const [row] = await query<{ version: string }>(
            url,
            "select version::text from public.notice where id = $1",
            [id]
          )
          await rt.run(session, {
            action: "update",
            object: NOTICE,
            id,
            expectedVersion: Number(row!.version),
            values: { title: `visible ${path}` },
          })
          clean("update", `visible ${path}`)
        } finally {
          await pool.end()
        }
      },
      `move_${path}`
    )
  await judge(
    "fallback",
    [PLATFORM_ROLES.command, PROVIDER_API_ROLES.anonymous],
    true
  )
  await judge("main", [PLATFORM_ROLES.command, readRoleOf()!], false)
}

it("old values stay closed after a real move, a second group and an ordinary change leave them alone", async () => {
  const before = await acceptDebt(
    withSql(withOldComments(layers(OLD)), OLD_SQL)
  )
  const first = withOldComments(layers(NEW))
  const second = layers(NEW)
  const [m0, m1, m2] = await Promise.all([before, first, second].map(modelOf))
  await withIdentityTarget(async (url) => {
    await establish(url, m0!)
    const owner = new pg.Client({ connectionString: url })
    await owner.connect()
    const actor = await seedRuntimeActor(owner, [ORG_ADMIN_ID]).finally(() =>
      owner.end()
    )
    const id = randomUUID()
    await query(
      url,
      `insert into notices values ('${id}', '${actor.org}', 'visible', '${MARK}', 5000000);
       insert into notice_rows values ('${randomUUID()}', '${id}', 'visible note', '${MARK}');
       insert into paper values ('${u(1)}', true); insert into sheet values ('${u(2)}');
       grant select (secret) on notice_rows to ${EXTERNAL};`
    )
    expect(await reads(url, EXTERNAL, "notices", "secret")).toEqual({
      table: true,
      column: true,
    })

    await inProject(async (dir) => {
      const applied = async (
        plan: string,
        planHash: string,
        allow: string[],
        group: boolean
      ) => {
        const input = { plan, planHash, allow }
        const rehearse = { ...input, rehearse: true }
        // Група репетирує лише на копії: власна дешевша за контейнер
        const rehearsed = group
          ? await withCopyOf(url, (copy) =>
              call(
                "apply",
                dir,
                url,
                { ...rehearse, copyUrlEnv: "COPY" },
                { COPY: copy }
              )
            )
          : await call("apply", dir, url, rehearse)
        expect(rehearsed.diagnostics).toEqual([])
        expect(rehearsed.data).toMatchObject({ status: "rolledBack" })
        const done = await call("apply", dir, url, input)
        expect(done.diagnostics).toEqual([])
        expect(done.data).toMatchObject({ status: "committed" })
      }
      const settled = async () => {
        const again = await call("plan", dir, url)
        expect(again.data, JSON.stringify(again.diagnostics)).toMatchObject({
          unchanged: true,
        })
        expect((await call("diff", dir, url)).data).toMatchObject({
          empty: true,
        })
      }
      const move = async (
        files: Map<string, string>,
        model: CompiledModel,
        tables: GroupTableDescription[],
        allow: string[]
      ) => {
        const artifact = planned(await planGroup(url, model, tables))
        // Старі гранти таблиць групи пункту доступу не дають
        expect(artifact.requiredPermissions).toEqual(allow)
        const file = `plans/${planFileName(artifact.fromHash, artifact.toHash)}`
        await write(dir, files)
        const path = join(dirname(dir), file)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, serializePlan(artifact))
        await applied(file, artifact.planHash, allow, true)
        await settled()
        return artifact
      }

      // Дрейф: поколонковий грант повз файли — у таблиці групи
      expect(errors(await planGroup(url, m1!, FIRST))).toEqual([
        "plan.promotion-drift",
      ])
      await query(url, `revoke select (secret) on notice_rows from ${EXTERNAL}`)
      // Рядок ТЧ тепер іде разом із власником: каскаду стара таблиця не мала
      await move(first, m1!, FIRST, ["remove:public.notice_rows"])

      for (const role of [USER, ANON, EXTERNAL])
        for (const table of ["notice", "notice_lines"])
          expect(
            await reads(url, role, table, "simetra_old_secret"),
            `${role} ${table}`
          ).toEqual(CLOSED)
      expect(await reads(url, USER, "notice", "title")).toEqual(COLUMN)
      expect(
        await query(
          url,
          "select (select id from paper) as paper, (select id from sheet) as sheet"
        )
      ).toEqual([{ paper: u(2), sheet: u(1) }])
      // Версії рядків прийшли зі старої колонки: послідовність починає після них,
      // інакше наступний запис дав би рядкові меншу версію
      expect(
        await query(
          url,
          "select (select version::int from notice) as version, nextval('simetra.row_version') > 5000000 as after"
        )
      ).toEqual([{ version: 5000000, after: true }])
      await answers(url, m1!, sessionOf(actor.user), id)

      // Друга група: копія носія пишеться, рядок без номера його не дістає
      const [task, project] = [u(5), u(4)]
      await query(
        url,
        `insert into project (id, org_id, description) values ('${project}', '${actor.org}', 'P');
         insert into task (id, org_id, date, assignee_id, project_id) values ('${task}', '${actor.org}', now(), '${actor.member}', '${project}');
         insert into comments (id, org_id, task_id, no) values ('${u(6)}', '${actor.org}', '${task}', null), ('${u(7)}', '${actor.org}', '${task}', '000000007'), ('${u(8)}', '${actor.org}', null, null)`
      )
      const next = await move(second, m2!, SECOND, [])
      // Відкладене першою групою друга не чіпає
      expect(
        next.steps
          .map((s) => s.sql)
          .filter((sql) => sql.includes("simetra_old_secret"))
      ).toEqual([])
      expect(next.steps.map((s) => s.origin)).toEqual(
        expect.arrayContaining(["group", "engine", "numbering", "carriers"])
      )
      expect(
        await query(
          url,
          "select code, task_id_assignee_id as assignee from task_comment order by id"
        )
      ).toEqual([
        { code: null, assignee: actor.member },
        { code: "000000007", assignee: actor.member },
        { code: null, assignee: null },
      ])
      expect(
        await query(
          url,
          "select count(*)::int as n from pg_trigger where tgenabled = 'D'"
        )
      ).toEqual([{ n: 0 }])

      // Звичайна зміна моделі: відкладеного не чіпає
      const latest = layers({
        ...NEW,
        [cat("Notice")]: {
          ...(NEW[cat("Notice")] as Json),
          attributes: [text(7612, "title"), text(7615, "body")],
        },
      })
      await write(dir, latest)
      const third = await call("plan", dir, url)
      expect(third.ok, JSON.stringify(third.diagnostics)).toBe(true)
      const { file, planHash, steps, requiredPermissions } =
        third.data as PlanData
      expect(requiredPermissions).toEqual([])
      expect(steps.filter((s) => s.sql.includes("simetra_old"))).toEqual([])
      await applied(file, planHash, [], false)
      await settled()
      expect(
        await query(
          url,
          "select n.simetra_old_secret as card, l.simetra_old_secret as line from notice n join notice_lines l on l.parent_id = n.id"
        )
      ).toEqual([{ card: MARK, line: MARK }])
      expect(await reads(url, USER, "notice", "body")).toEqual(COLUMN)
      expect(await reads(url, USER, "notice", "simetra_old_secret")).toEqual(
        CLOSED
      )

      // Чесне читання правами власника проходить і стоїть далі поруч із витоками
      const honest = { "sql/public/honest.sql": HONEST }
      const open = await modelOf(await acceptDebt(withSql(latest, honest)))
      const passed = await plan(url, open)
      expect(codes(passed)).toEqual([
        "plan.deferred-read",
        "plan.schema-only-proof",
      ])
      expect(passed.diagnostics[0]!.params).toMatchObject({
        count: 1,
        places: "public.notice_private: sql/public/honest.sql:7 whole row",
      })

      // Компілятор не пускає відкритої `PUBLIC` definer-функції без декларації, а
      // база її мати може: тут відкликання прибрано вже з моделі
      const shut = await modelOf(
        await acceptDebt(withSql(latest, { "sql/public/bare.sql": BARE }))
      )
      const revoke =
        "grant:revoke:function:public.notice_bare(uuid):public:execute"
      const bare = {
        ...shut,
        sqlUnits: shut.sqlUnits.filter((x) => x.identity !== revoke),
        creationOrder: shut.creationOrder.filter(
          (x) => x.type !== "unit" || x.identity !== revoke
        ),
      }
      expect(bare.sqlUnits).toHaveLength(shut.sqlUnits.length - 1)
      expect(
        (await plan(url, bare)).diagnostics
          .filter((d) => d.code.startsWith("plan.deferred"))
          .map(({ code, params }) => [
            code,
            params!.object ?? params!.places,
            params!.roles,
          ])
      ).toEqual([
        ["plan.deferred-exposed", "public.notice_bare(uuid)", "PUBLIC"],
        [
          "plan.deferred-read",
          "public.notice_bare(text): sql/public/bare.sql:4 whole row",
          undefined,
        ],
      ])

      // Без сторожа витік справжній: кожна роль читає старе значення
      const leaking = await modelOf(
        await acceptDebt(
          withSql(latest, { ...honest, "sql/public/leaks.sql": LEAKS })
        )
      )
      const dependents: unknown[] = []
      const blind = planned(
        await buildPlan(
          engine,
          { ...dbs, reader: unguarded(url, dependents) },
          leaking,
          { target: { url } },
          []
        )
      )
      // Ціле значення рядка залежності не дає, а зірка й назва колонки дають
      const secret = { table: "notice", column: "simetra_old_secret" }
      const on = { schema: "public", ...secret }
      expect(dependents).toHaveLength(2)
      expect(dependents).toEqual(
        expect.arrayContaining([
          { space: "relation", name: "notice_star", signature: null, ...on },
          {
            space: "function",
            name: "notice_atomic",
            signature: "public.notice_atomic()",
            ...on,
          },
        ])
      )
      expect((await applyGroup(url, blind, leaking)).status).toBe("committed")
      for (const [role, sql] of [
        [EXTERNAL, "select notice_rows()"],
        [USER, "select x from notice_json"],
        [ANON, "select simetra_old_secret from notice_star"],
        [EXTERNAL, "select x from notice_kept"],
        [EXTERNAL, "select notice_atomic()"],
      ] as const)
        await withRuntimeLogin(
          url,
          [role],
          async (login) =>
            expect(JSON.stringify(await query(login, sql)), sql).toContain(
              MARK
            ),
          "move_leak",
          { inherit: true }
        )

      // Зі сторожем той самий стан — відмова, хоч кроків у плані вже немає
      const stopped = await plan(url, leaking)
      expect(stopped.status).toBe("refused")
      const found = stopped.diagnostics.filter(
        (d) => d.code === "plan.deferred-exposed"
      )
      const at = (line: number) => `sql/public/leaks.sql:${line} whole row`
      const columns = "public.notice: id, org_id"
      expect(
        found.map(({ params }) => [
          params!.object,
          params!.roles,
          params!.places,
        ])
      ).toEqual([
        [
          "public.notice_atomic()",
          EXTERNAL,
          "public.notice_atomic(): sql/public/leaks.sql:15 old column",
        ],
        ["public.notice_rows()", EXTERNAL, `public.notice_rows(): ${at(2)}`],
        [
          "public.notice_kept",
          EXTERNAL,
          `public.notice_kept -> public.notice_closed(): ${at(10)}`,
        ],
        ["public.notice_json", USER, `public.notice_json: ${at(5)}`],
        ["public.notice_star", ANON, `public.notice_star: ${at(7)}`],
      ])
      for (const { params } of found) {
        expect(params!.columns).toContain(columns)
        expect(params!.columns).not.toContain("simetra_old")
      }
    })
  })
}, 600_000)

it("checks the predefined row of a moved table under its old names", async () => {
  const old = adopted(7950, "Languages", "langs", [
    col(7951, "tag", "tag", { type: "String", length: 12 }),
    text(7952, "label"),
  ])
  const languages = languagesLayer()
  const after = await modelOf(policyDomain(profileLayer(), languages))
  const before = await modelOf(
    policyDomain(profileLayer(), {
      [ct("Languages")]: { ...old, kindLabel: LANGUAGES_TABLE },
    })
  )
  const group = [
    moved(
      "langs",
      { id: "id", code: "tag", description: "label" },
      {},
      "public"
    ),
  ]
  await withIdentityTarget(async (url) => {
    await establish(url, before)
    // Рядок основної мови без мітки платформи: засів упав би на `23505`
    await query(url, `insert into langs values ('${u(1)}', 'uk', 'Mova')`)
    expect(errors(await planGroup(url, after, group))).toEqual([
      "apply.primary-language-changed",
    ])
    await query(url, "update langs set tag = 'en'")
    await pass(url, after, group)
    expect(
      await query(url, `select code from ${LANGUAGES_TABLE} order by code`)
    ).toEqual([{ code: "en" }, { code: "uk" }])
  })
}, 300_000)
