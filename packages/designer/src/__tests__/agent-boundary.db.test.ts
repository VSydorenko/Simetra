import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  CommandFailure,
  type DiagnosticRecord,
  type Operation,
  type SessionClaims,
} from "simetra/model"
import { createAgentCore, fromPgPool, type AgentCore } from "simetra/server"
import {
  ROLE_FILE,
  catalog,
  grant,
  objects,
  policyDomain,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  acceptDebt,
  uuid,
} from "../../../simetra/src/compiler/__tests__/helpers"
import { profileLayer } from "../../../simetra/test/support"
import { queryAs } from "../../../simetra/test/db/connection"
import {
  committed,
  seedMember,
  seedUnderMaintenance,
  sessionOf,
} from "./support/db"
import {
  heldLogin,
  heldTarget,
  runtime,
  type Env,
} from "./tenant-creation.support"

/**
 * Межа агента на прийнятій таблиці (`docs/architecture/rights.md` «Act-as і
 * закріплення»): домен, чий `CHECK` читає таку таблицю, і план запиту людини.
 * Модель окрема від `agent-guard.db.test.ts`: такий домен робить читачем
 * кожен обробник, тож контролів без запобіжника там не лишилось би. DB-рівень:
 * `CHECK` домену й план запиту рахує Postgres.
 */

const WRITER = uuid(9800)
const ENTRY = { kind: "Catalog", name: "Entry" } as const

const column = (id: number, name: string, type: string, rest = {}) => ({
  id: uuid(id),
  name,
  physicalName: name,
  type,
  ...rest,
})
const adopted = (id: number, name: string, columns: object[]) => ({
  id: uuid(id),
  kind: "CustomTable",
  name,
  physicalName: name.toLowerCase(),
  kindLabel: name.toLowerCase(),
  scope: "none",
  rowLevelSecurity: "enabled",
  columns: [column(id + 1, "id", "UUID", { notNull: true }), ...columns],
  primaryKey: { name: `${name.toLowerCase()}_pkey`, columns: ["id"] },
})

const layer: Layer = {
  "custom-tables/Allowed/Allowed.meta.json": adopted(9810, "Allowed", [
    column(9812, "number", "Integer"),
  ]),
  "custom-tables/Bench/Bench.meta.json": adopted(9820, "Bench", [
    column(9822, "owner", "UUID"),
    column(9823, "label", "String", { length: 200 }),
  ]),
  "catalogs/Entry/Entry.meta.json": catalog(uuid(9830), "Entry", "entry", {
    numbering: { autonumber: false },
    attributes: [column(9831, "number", "Integer")],
  }),
  "event-subscriptions/Checked/Checked.meta.json": {
    id: uuid(9840),
    kind: "EventSubscription",
    name: "Checked",
    physicalName: "a_checked",
    sources: [ENTRY],
    event: "beforeWrite",
    handler: { schema: "public", name: "checked" },
  },
  [ROLE_FILE("ProbeWriter")]: role(
    WRITER,
    "ProbeWriter",
    { scopeKind: "org" },
    {
      grants: [grant(objects(["Catalog", "Entry"]), ["read", "create"], "any")],
    }
  ),
}

const ROLES = ["simetra_anon", "simetra_command", "simetra_user"].join(", ")
/** Політика автора відкриває все: рядка вона не тримає. */
const open = (table: string) =>
  `CREATE POLICY ${table}_open ON public.${table} AS PERMISSIVE FOR ALL TO ${ROLES} USING (true) WITH CHECK (true);\n` +
  `GRANT SELECT ON TABLE public.${table} TO ${ROLES};\n`

/**
 * Обробник прийнятої таблиці не називає: її читає лише `CHECK` домену. `NULL`
 * дозволено: PL/pgSQL перевіряє ним змінну вже під час оголошення.
 */
const DOMAIN = `
CREATE FUNCTION public.is_allowed(p bigint) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT p IS NULL OR EXISTS (SELECT 1 FROM public.allowed a WHERE a.number = p) $$;
CREATE DOMAIN public.allowed_number AS bigint CHECK (public.is_allowed(VALUE));
CREATE FUNCTION public.checked() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ DECLARE v public.allowed_number; BEGIN v := NEW.number; RETURN NEW; END $$;
`

const files = () => {
  const out = policyDomain(profileLayer(), layer)
  out.set("sql/public/adopted.sql", open("allowed") + open("bench"))
  out.set("sql/public/domain.sql", DOMAIN)
  return acceptDebt(out)
}

const target = heldTarget(
  files,
  async (owner) => {
    const org = randomUUID()
    await seedUnderMaintenance(owner, async () => {
      await owner.query("INSERT INTO public.organization (id) VALUES ($1)", [
        org,
      ])
    })
    const { user } = await seedMember(owner, [org], [WRITER])
    await committed(owner, async () => {
      await owner.query(
        "INSERT INTO public.allowed (id, number) VALUES (gen_random_uuid(), 7)"
      )
      await owner.query(
        "INSERT INTO public.bench (id, owner, label) SELECT gen_random_uuid(), CASE WHEN g % 100 = 0 THEN $1::uuid ELSE gen_random_uuid() END, md5(g::text) FROM generate_series(1, 20000) g",
        [user]
      )
    })
    return { org, user }
  },
  ["rights.scope-kind-unread", "sql.definer-reads-rls"]
)

let url = ""
const login = heldLogin(() => url, "agent_boundary")
let env: Env
let core: AgentCore
/** Події журналу: відповідь помилку бази не розкриває, журнал її називає. */
const records: DiagnosticRecord[] = []

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  core = createAgentCore({
    runtime: await runtime(env, fromPgPool(env.direct), {
      diagnostics: (batch) => void records.push(...batch),
    }),
  })
}, 180_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

const human = () => sessionOf(env.users.user!)
const agent = (): SessionClaims => ({
  ...human(),
  act: { sub: "boundary-agent" },
})

describe("a domain whose CHECK reads an adopted table", () => {
  /** Уся відповідь і чи є рядок після неї. */
  async function create(session: SessionClaims, number: number) {
    const id = randomUUID()
    const operation = {
      action: "create",
      object: ENTRY,
      id,
      values: { org: env.users.org, number },
    } as unknown as Operation
    let answer: unknown = "done"
    try {
      await core.execute(session, [operation])
    } catch (error) {
      if (!(error instanceof CommandFailure)) throw error
      answer = error.error
    }
    const { rowCount } = await env.owner.query(
      "SELECT 1 FROM public.entry WHERE id = $1",
      [id]
    )
    return { answer, written: rowCount === 1 }
  }
  /** Приведення під роллю запиту: саме воно виконує `CHECK`. */
  async function cast(session: SessionClaims, number: number) {
    await env.owner.query("BEGIN")
    try {
      return await queryAs(
        env.owner,
        "user",
        session,
        `SELECT ${number}::public.allowed_number AS number`
      )
    } finally {
      await env.owner.query("ROLLBACK")
    }
  }

  it("the boundary empties the CHECK for the agent, not for the user", async () => {
    expect(await cast(human(), 7)).toEqual({ rows: [{ number: "7" }] })
    expect(await cast(human(), 8)).toEqual({ code: "23514" })
    expect(await cast(agent(), 7)).toEqual({ code: "23514" })
  })

  it("the agent gets the refusal of the guard for either value", async () => {
    const refused = {
      answer: {
        code: "command.forbidden",
        reason: "handler-reads-adopted",
        object: ENTRY,
        fate: "not_applied",
      },
      written: false,
    }
    expect(await create(agent(), 7)).toEqual(refused)
    expect(await create(agent(), 8)).toEqual(refused)
  })

  it("the user is answered by the CHECK itself", async () => {
    expect(await create(human(), 7)).toEqual({ answer: "done", written: true })
    records.length = 0
    expect(await create(human(), 8)).toEqual({
      answer: { code: "command.internal", fate: "not_applied" },
      written: false,
    })
    expect(
      records.flatMap(({ event }) =>
        event.name === "runtime.database-error" ? [event.database] : []
      )
    ).toEqual([
      {
        sqlstate: "23514",
        schema: "public",
        constraint: "allowed_number_check",
      },
    ])
  })
})

describe("the plan of a user over an adopted table", () => {
  /**
   * Планувальник без порогів таблиці, машини й налаштувань стека: план вирішує
   * лише форма політики.
   */
  const PLANNER = [
    "SET LOCAL debug_parallel_query = off",
    "SET LOCAL enable_indexonlyscan = off",
    "SET LOCAL jit = off",
    "SET LOCAL max_parallel_workers_per_gather = 0",
    "SET LOCAL min_parallel_table_scan_size = 0",
    "SET LOCAL parallel_setup_cost = 0",
    "SET LOCAL parallel_tuple_cost = 0",
    "SET LOCAL random_page_cost = 4",
    "SET LOCAL seq_page_cost = 1",
  ]

  /**
   * План запиту людини з межею (`bounded`) і без неї (`free`) — під роллю
   * запиту: власник обходить RLS, і його план політик не має. Рядки плану без
   * відступів. Нічого не лишає.
   */
  async function plans(sql: string, setup: readonly string[] = []) {
    const explain = async () => {
      const plan = await queryAs<{ "QUERY PLAN": string }>(
        env.owner,
        "user",
        human(),
        `EXPLAIN (COSTS OFF) ${sql}`
      )
      if (!("rows" in plan)) throw new Error(`EXPLAIN refused: ${plan.code}`)
      return plan.rows.map((r) => r["QUERY PLAN"].trim())
    }
    await env.owner.query("BEGIN")
    try {
      for (const statement of [...PLANNER, ...setup])
        await env.owner.query(statement)
      await env.owner.query("ANALYZE public.bench")
      const bounded = await explain()
      await env.owner.query("DROP POLICY bench_act_closed ON public.bench")
      return { bounded, free: await explain() }
    } finally {
      await env.owner.query("ROLLBACK")
    }
  }

  it("stays parallel, and the boundary is computed once per query", async () => {
    expect(
      await plans("SELECT count(*) FROM public.bench", [
        "SET LOCAL max_parallel_workers_per_gather = 2",
      ])
    ).toEqual({
      bounded: [
        "Finalize Aggregate",
        "InitPlan 1",
        "->  Result",
        "->  Gather",
        "Workers Planned: 2",
        "->  Partial Aggregate",
        "->  Parallel Seq Scan on bench",
        "Filter: (InitPlan 1).col1",
      ],
      free: [
        "Finalize Aggregate",
        "->  Gather",
        "Workers Planned: 2",
        "->  Partial Aggregate",
        "->  Parallel Seq Scan on bench",
      ],
    })
  })

  const EQUAL = "SELECT * FROM public.bench WHERE label = 'abc'"
  const LIKE = "SELECT * FROM public.bench WHERE label LIKE 'abc%'"
  const LABEL_INDEX =
    "CREATE INDEX bench_label ON public.bench (label varchar_pattern_ops)"
  /** Політика автора, що вже фільтрує рядки. */
  const OWN = [
    LABEL_INDEX,
    "CREATE INDEX bench_owner ON public.bench (owner)",
    "DROP POLICY bench_open ON public.bench",
    "CREATE POLICY bench_own ON public.bench FOR SELECT TO simetra_user USING (owner = (SELECT simetra.current_user_id()))",
  ]
  /** Вузли сканування плану: назва індексу або повний прохід. */
  const scans = (plan: readonly string[]) =>
    plan.filter((line) => /\bScan\b/.test(line))
  const byOwner = ["Index Scan using bench_owner on bench"]
  const byLabel = ["Index Scan using bench_label on bench"]

  it.each([
    ["the author's policy filters rows, equality", OWN, EQUAL, byOwner],
    ["the author's policy filters rows, LIKE", OWN, LIKE, byOwner],
    ["the author's policy is open, equality", [LABEL_INDEX], EQUAL, byLabel],
  ])("keeps the index: %s", async (_, setup, sql, index) => {
    const { bounded, free } = await plans(sql, setup)
    expect(scans(free)).toEqual(index)
    expect(scans(bounded)).toEqual(index)
  })

  // Відоме обмеження: за будь-якої політики з умовою Postgres не робить
  // не-`leakproof` оператор умовою індексу
  it("loses the index of LIKE only where the author's policy is open", async () => {
    const { bounded, free } = await plans(LIKE, [LABEL_INDEX])
    expect(scans(free)).toEqual(byLabel)
    expect(scans(bounded)).toEqual(["Seq Scan on bench"])
  })
})
