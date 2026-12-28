import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  CommandFailure,
  ZERO_UUID,
  type DiagnosticRecord,
  type Operation,
  type SessionClaims,
} from "simetra/model"
import {
  adoptedLayer,
  loadSqlParser,
  platformRecogniser,
} from "simetra/compiler"
import { createAgentCore, fromPgPool, type AgentCore } from "simetra/server"
import {
  ROLE_FILE,
  catalog,
  grant,
  objects,
  policyDomain,
  refAttribute,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  acceptDebt,
  uuid,
} from "../../../simetra/src/compiler/__tests__/helpers"
import { profileLayer } from "../../../simetra/test/support"
import { commandAs, queryAs } from "../../../simetra/test/db/connection"
import { extractDesired } from "../schema-engine/__tests__/engine-extract.support"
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
 * закріплення»): домен, чий `CHECK` читає таку таблицю, план запиту людини,
 * політика автора, що кличе функцію теки, і відповідь входу агента.
 * Модель окрема від `agent-guard.db.test.ts`: такий домен робить читачем
 * кожен обробник, тож контролів без запобіжника там не лишилось би. DB-рівень:
 * `CHECK` домену, план запиту й порядок умов політик рахує Postgres.
 */

const WRITER = uuid(9800)
const ENTRY = { kind: "Catalog", name: "Entry" } as const
const LINK = { kind: "Catalog", name: "Link" } as const
const FLAT = { kind: "CustomTable", name: "Flat" } as const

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
  "custom-tables/Traced/Traced.meta.json": adopted(9850, "Traced", []),
  "custom-tables/Loud/Loud.meta.json": adopted(9855, "Loud", []),
  "catalogs/Link/Link.meta.json": catalog(uuid(9860), "Link", "link", {
    numbering: { autonumber: false },
    attributes: [
      refAttribute(9861, "quiet", "quiet_id", {
        kind: "CustomTable",
        name: "Bench",
      }),
      refAttribute(9862, "loud", "loud_id", {
        kind: "CustomTable",
        name: "Loud",
      }),
      refAttribute(9863, "flat", "flat_id", FLAT),
      column(9864, "either", "Ref", { allowedTypes: [FLAT, ENTRY] }),
      { ...refAttribute(9865, "many", "many_ids", FLAT), array: true },
      column(9866, "note", "String", { length: 50 }),
    ],
    tabularSections: [
      {
        id: uuid(9867),
        name: "lines",
        physicalName: "link_lines",
        attributes: [
          refAttribute(9868, "flat", "flat_id", FLAT),
          column(9869, "note", "String", { length: 50 }),
        ],
      },
    ],
  }),
  "custom-tables/Flat/Flat.meta.json": adopted(9870, "Flat", [
    column(9872, "owner", "UUID"),
  ]),
  "information-registers/Marks/Marks.meta.json": {
    id: uuid(9875),
    kind: "InformationRegister",
    name: "Marks",
    physicalName: "marks",
    kindLabel: "marks",
    scope: "org",
    dimensions: [column(9876, "code", "String", { length: 50 })],
    resources: [
      column(9877, "note", "String", { length: 50 }),
      refAttribute(9878, "flat", "flat_id", FLAT),
    ],
  },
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
      grants: [
        grant(
          objects(["Catalog", "Entry"], ["Catalog", "Link"]),
          ["read", "create", "update"],
          "any"
        ),
        grant(
          objects(["InformationRegister", "Marks"]),
          ["read", "append", "write"],
          "any"
        ),
      ],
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

/**
 * Функції політик: `traced_row` і `loud_row` беруть колонку рядка — перша
 * лишає слід, друга падає; `flat_key` рядка не бере й падає вже тоді, коли запит
 * до таблиці планують.
 */
const JUDGES = `
CREATE FUNCTION public.traced_row(p uuid) RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = '' AS $$ BEGIN RAISE NOTICE 'judged'; RETURN true; END $$;
CREATE POLICY traced_read ON public.traced AS PERMISSIVE FOR SELECT TO ${ROLES} USING (public.traced_row(id));
CREATE FUNCTION public.loud_row(p uuid) RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = '' AS $$ BEGIN RAISE EXCEPTION 'the value is %', p; END $$;
CREATE POLICY loud_read ON public.loud AS PERMISSIVE FOR SELECT TO ${ROLES} USING (public.loud_row(id));
CREATE FUNCTION public.flat_key() RETURNS uuid LANGUAGE plpgsql STABLE SET search_path = '' AS $$ BEGIN RAISE EXCEPTION 'the value is secret'; END $$;
CREATE POLICY flat_read ON public.flat AS PERMISSIVE FOR SELECT TO ${ROLES} USING (owner = public.flat_key());
GRANT SELECT ON TABLE public.traced, public.loud, public.flat TO ${ROLES};
`

const files = () => {
  const out = policyDomain(profileLayer(), layer)
  out.set("sql/public/adopted.sql", open("allowed") + open("bench"))
  out.set("sql/public/domain.sql", DOMAIN)
  out.set("sql/public/judges.sql", JUDGES)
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
      for (const table of ["traced", "loud", "flat"])
        await owner.query(
          `INSERT INTO public.${table} (id) VALUES (gen_random_uuid())`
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
      values: { description: "Entry", org: env.users.org, number },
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

it("the catalog prints the boundary as the compiler writes it", async () => {
  const parse = await loadSqlParser()
  const [layer] = adoptedLayer(
    { schema: "app", name: "doc", rowLevelSecurity: "enabled" },
    parse
  )
  const { model } = await extractDesired(
    `CREATE SCHEMA app; CREATE TABLE app.doc (id uuid PRIMARY KEY); ALTER TABLE app.doc ENABLE ROW LEVEL SECURITY; ${layer!.sql}`,
    { schemas: ["app"] }
  )
  const live = model.units.filter((u) => u.class === "policy")
  expect(live.map((u) => u.identity)).toEqual(["policy:app.doc.doc_act_closed"])
  // Дерево оператора цілком, без правила нормалізації
  const known = platformRecogniser({ tables: [], units: [layer!] }, parse)
  expect(known.unit(live[0]!)).toBe(true)
  expect(
    known.unit({
      ...live[0]!,
      sql: "CREATE POLICY doc_act_closed ON app.doc FOR SELECT USING (true)",
    })
  ).toBe(false)
})

describe("an author's policy over a column of the row", () => {
  /** Рядки читання й сліди функції: повідомлення сервера відкат не стирає. */
  async function read(role: "command" | "user", session: SessionClaims) {
    let judged = 0
    const listen = (notice: { message?: string }) => {
      if (notice.message === "judged") judged++
    }
    const sql = "SELECT id FROM public.traced"
    env.owner.on("notice", listen)
    await env.owner.query("BEGIN")
    try {
      const result =
        role === "user"
          ? await queryAs(env.owner, "user", session, sql)
          : await commandAs(env.owner, session, undefined, sql)
      if (!("rows" in result)) throw new Error(`read refused: ${result.code}`)
      return { rows: result.rows.length, judged }
    } finally {
      await env.owner.query("ROLLBACK")
      env.owner.off("notice", listen)
    }
  }

  it.each(["command", "user"] as const)(
    "a read under the role %s runs it for a person, not for the agent",
    async (role) => {
      expect(await read(role, human())).toEqual({ rows: 1, judged: 1 })
      expect(await read(role, agent())).toEqual({ rows: 0, judged: 0 })
    }
  )

  it("its error does not change the refusal of a reference for the agent", async () => {
    const answer = async (
      session: SessionClaims,
      attribute: string,
      table: string
    ) => {
      const { rows } = await env.owner.query<{ id: string }>(
        `SELECT id FROM public.${table} LIMIT 1`
      )
      records.length = 0
      const operation = {
        action: "create",
        object: LINK,
        id: randomUUID(),
        values: {
          description: "Link",
          org: env.users.org,
          [attribute]: rows[0]!.id,
        },
      } as unknown as Operation
      const error = await core.execute(session, [operation]).then(
        () => "done",
        (e: unknown) => {
          if (e instanceof CommandFailure) return e.error
          throw e
        }
      )
      const events = records
        .map(({ event }) => event)
        .filter((e) => e.name === "runtime.database-error")
      return { error, events, key: rows[0]!.id }
    }
    const refused = (path: string) => ({
      code: "command.invalid",
      path,
      pathKind: "attribute",
      object: LINK,
      fate: "not_applied",
    })
    const quiet = await answer(agent(), "quiet", "bench")
    const loud = await answer(agent(), "loud", "loud")
    expect([quiet.error, quiet.events]).toEqual([refused("quiet"), []])
    expect([loud.error, loud.events]).toEqual([refused("loud"), []])
    // Людині функція справді падає: відповідь і подія значення не несуть
    const person = await answer(human(), "loud", "loud")
    expect(person.error).toEqual({
      code: "command.internal",
      fate: "not_applied",
    })
    expect(person.events).toMatchObject([{ database: { sqlstate: "P0001" } }])
    expect(JSON.stringify(person.events)).not.toContain(person.key)
  })
})

describe("the command core under act does not read an adopted table", () => {
  // Політика `flat` падає, щойно запит до таблиці планують: відповідь, інша за
  // `command.internal`, і порожній журнал кажуть, що запиту не було
  let flat = ""
  let entry = ""
  beforeAll(async () => {
    const { rows } = await env.owner.query<{ id: string }>(
      "SELECT id FROM public.flat"
    )
    flat = rows[0]!.id
    entry = randomUUID()
    await env.owner.query(
      "INSERT INTO public.entry (id, org_id) VALUES ($1, $2)",
      [entry, env.users.org]
    )
  })

  async function answer(session: SessionClaims, operation: object) {
    records.length = 0
    const result = await core
      .execute(session, [operation as unknown as Operation])
      .then(
        () => "done",
        (error: unknown) => {
          if (error instanceof CommandFailure) return error.error
          throw error
        }
      )
    const failed = records.filter(
      ({ event }) => event.name === "runtime.database-error"
    )
    return { result, failed: failed.length }
  }
  const create = (rest: object) => ({
    action: "create",
    object: LINK,
    id: randomUUID(),
    ...rest,
  })
  const header = (values: object) =>
    create({ values: { description: "Link", org: env.users.org, ...values } })
  const lines = (...rows: object[]) =>
    create({
      values: { description: "Link", org: env.users.org },
      tabularSections: {
        lines: rows.map((row) => ({ ref: randomUUID(), ...row })),
      },
    })
  const typed = (type: string, id: string) => ({ type, id })
  const refused = (path: string) => ({
    result: {
      code: "command.invalid",
      path,
      pathKind: "attribute",
      object: LINK,
      fate: "not_applied",
    },
    failed: 0,
  })
  const DONE = { result: "done", failed: 0 }

  it.each<[string, string, (key: string) => object]>([
    ["a direct reference", "flat", (key) => header({ flat: key })],
    [
      "one of the allowed types",
      "either",
      (key) => header({ either: typed("CustomTable.Flat", key) }),
    ],
    ["an array", "many", (key) => header({ many: [key] })],
    ["a tabular section", "lines.flat", (key) => lines({ flat: key })],
  ])("a new value is refused: %s", async (_, path, operation) => {
    expect(await answer(agent(), operation(flat))).toEqual(refused(path))
    expect(await answer(agent(), operation(randomUUID()))).toEqual(
      refused(path)
    )
    // Людині ядро таблицю читає, як і раніше: політика падає
    expect(await answer(human(), operation(flat))).toEqual({
      result: { code: "command.internal", fate: "not_applied" },
      failed: 1,
    })
  })

  it("empty values and a target of another allowed type pass", async () => {
    const empty = { flat: null, either: null, many: [] }
    expect(await answer(agent(), header(empty))).toEqual(DONE)
    expect(await answer(agent(), lines({ flat: null, note: "x" }))).toEqual(
      DONE
    )
    const other = header({ either: typed("Catalog.Entry", entry) })
    expect(await answer(agent(), other)).toEqual(DONE)
    // Невидимий рядок довідника відмовляє й у тій самій гілці
    expect(
      await answer(
        agent(),
        header({ either: typed("Catalog.Entry", randomUUID()) })
      )
    ).toEqual(refused("either"))
  })

  it("an unchanged reference stays while another field changes", async () => {
    const link = randomUUID()
    const line = randomUUID()
    await committed(env.owner, async () => {
      await env.owner.query(
        "INSERT INTO public.link (id, org_id, flat_id, either_type, either_id, many_ids) VALUES ($1, $2, $3, 'flat', $3, ARRAY[$3::uuid])",
        [link, env.users.org, flat]
      )
      await env.owner.query(
        "INSERT INTO public.link_lines (id, parent_id, org_id, line_number, flat_id) VALUES ($1, $2, $3, 1, $4)",
        [line, link, env.users.org, flat]
      )
    })
    const row = async () =>
      (
        await env.owner.query(
          "SELECT l.version::int, l.note, l.flat_id, l.either_id, l.many_ids, s.note AS line, s.flat_id AS line_flat FROM public.link l JOIN public.link_lines s ON s.parent_id = l.id WHERE l.id = $1",
          [link]
        )
      ).rows[0] as { version: number }
    const update = async (rest: object) =>
      answer(agent(), {
        action: "update",
        object: LINK,
        id: link,
        expectedVersion: (await row()).version,
        ...rest,
      })
    expect(await update({ values: { note: "a" } })).toEqual(DONE)
    expect(
      await update({
        values: {
          note: "b",
          flat,
          either: typed("CustomTable.Flat", flat),
          many: [flat],
        },
        tabularSections: { lines: [{ ref: line, flat, note: "c" }] },
      })
    ).toEqual(DONE)
    expect(await row()).toMatchObject({
      note: "b",
      flat_id: flat,
      either_id: flat,
      many_ids: [flat],
      line: "c",
      line_flat: flat,
    })
    expect(await update({ values: { flat: randomUUID() } })).toEqual(
      refused("flat")
    )
  })

  it("the record set of a register: refused when new, kept when unchanged", async () => {
    const write = async (
      session: SessionClaims,
      record: object,
      existing = false
    ) => {
      await env.owner.query("BEGIN")
      try {
        if (existing)
          await env.owner.query(
            "INSERT INTO public.marks (org_id, code, flat_id) VALUES ($1, 'a', $2)",
            [env.users.org, flat]
          )
        const result = await commandAs(
          env.owner,
          session,
          { action: "write", object: "marks", root: ZERO_UUID },
          "SELECT public.marks_write($1::jsonb, $2::jsonb, NULL, 'replace')",
          {
            params: [
              JSON.stringify({ org_id: env.users.org }),
              JSON.stringify([{ code: "a", ...record }]),
            ],
          }
        )
        return "rows" in result ? "done" : [result.code, result.detail]
      } finally {
        await env.owner.query("ROLLBACK")
      }
    }
    const invalid = ["22023", "records.0.flat_id"]
    expect(await write(agent(), { flat_id: flat })).toEqual(invalid)
    expect(await write(agent(), { flat_id: randomUUID() })).toEqual(invalid)
    expect(await write(agent(), { flat_id: null, note: "x" })).toBe("done")
    expect(await write(agent(), { flat_id: flat, note: "x" }, true)).toBe(
      "done"
    )
    expect(await write(human(), { flat_id: flat })).toEqual([
      "P0001",
      undefined,
    ])
  })
})

describe("the agent entrance answers for an adopted table as for an unknown object", () => {
  const ADOPTED = { kind: "CustomTable", name: "Bench" }
  const UNKNOWN = { kind: "Catalog", name: "Nowhere" }

  const refusalOf = (call: () => unknown) =>
    Promise.resolve()
      .then(call)
      .then(
        () => "done",
        (error: unknown) => {
          if (error instanceof CommandFailure) return error.error
          throw error
        }
      )

  it.each([
    [
      "read",
      (object: object) => core.read(agent(), { object, limit: 10 } as never),
      { code: "command.invalid", path: "object", pathKind: "structural" },
    ],
    [
      "write",
      (object: object) =>
        core.execute(agent(), [
          {
            action: "create",
            object,
            id: randomUUID(),
            values: { label: "x" },
          } as unknown as Operation,
        ]),
      {
        code: "command.invalid",
        path: "0.object",
        pathKind: "structural",
        fate: "not_applied",
      },
    ],
    [
      "ctx.read of a hook",
      async (object: object) => {
        const hooked = await runtime(env, fromPgPool(env.direct), {
          objectModules: {
            "Catalog.Link": {
              async beforeWrite({ ctx, draft }) {
                await ctx.read({ object, limit: 10 } as never)
                return draft
              },
            },
          },
        })
        await createAgentCore({ runtime: hooked }).execute(agent(), [
          {
            action: "create",
            object: LINK,
            id: randomUUID(),
            values: { description: "Link", org: env.users.org },
          } as unknown as Operation,
        ])
      },
      {
        code: "command.invalid",
        path: "object",
        pathKind: "structural",
        fate: "not_applied",
      },
    ],
  ])("%s", async (_, call, expected) => {
    expect(await refusalOf(() => call(UNKNOWN))).toEqual(expected)
    expect(await refusalOf(() => call(ADOPTED))).toEqual(expected)
  })
})

it("a direct INSERT names the policy that refused it, whoever wrote it", async () => {
  const insert = async (session: SessionClaims, setup: readonly string[]) => {
    await env.owner.query("BEGIN")
    try {
      for (const sql of setup) await env.owner.query(sql)
      const result = await commandAs(
        env.owner,
        session,
        undefined,
        "INSERT INTO public.bench (id) VALUES (gen_random_uuid())"
      )
      return "rows" in result ? "done" : [result.code, result.message]
    } finally {
      await env.owner.query("ROLLBACK")
    }
  }
  const GRANT = `GRANT INSERT ON TABLE public.bench TO ${ROLES}`
  const refused = (policy: string) => [
    "42501",
    `new row violates row-level security policy "${policy}" for table "bench"`,
  ]
  expect(await insert(human(), [GRANT])).toBe("done")
  expect(await insert(agent(), [GRANT])).toEqual(refused("bench_act_closed"))
  expect(
    await insert(human(), [
      GRANT,
      `CREATE POLICY bench_check ON public.bench AS RESTRICTIVE FOR INSERT TO ${ROLES} WITH CHECK (false)`,
    ])
  ).toEqual(refused("bench_check"))
})
