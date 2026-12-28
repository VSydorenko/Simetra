import { randomUUID } from "node:crypto"
import type pg from "pg"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { COMMAND_SETTING } from "simetra/model"
import { executeGrants } from "../../../simetra/src/compiler/sql/execute-grants"
import { loadSqlParser } from "../../../simetra/src/compiler/sql/parse"
import { generatedUnit } from "../../../simetra/src/compiler/sql/units"
import {
  grant,
  role,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  MARK_KEEPER_ROLE_ID,
  ROLE_FILE,
  asStackSuperuser,
  claimsFor,
  commandAs,
  markPropagationLayer,
  markRuntimeLayer,
  policyDomain,
  profileLayer,
  setLocalSetting,
  uuid,
  waitForLock,
  withSql,
} from "../../../simetra/test/support"
import {
  failureOf,
  openCommand,
  session,
  withObserver,
} from "./command-sessions.support"
import {
  applyOn,
  committed,
  heldResource,
  planOn,
  seedMember,
  seedRuntimeActor,
  seedUnderMaintenance,
  withModelTarget,
  type RuntimeActor,
} from "./support/db"

/**
 * `<t>_lock` між сесіями й після оновлення бази (ADR-0204). Порядок замків і
 * склад функцій схеми видно лише в Postgres: перший — між з'єднаннями над
 * закоміченими даними, другий — після плану над попередньою версією. Тут і
 * гілка `post`: її вердикт і силу замка дають політики й сусідня сесія.
 *
 * Модель одна: `Party` — дерево груп, `Deal` — дерево під нею. `Deal`
 * публікується, а його обробник може присвоїти батька, тож замок ієрархії
 * бере кожна дія над ним.
 */

const DEAL_PUBLISHER_ID = uuid(8890)
/** Без права `post` і з ним: саме `post` вимагає `update` ще в ролі. */
const TASK_POSTER_ID = uuid(8892)
const TASK_CHANGER_ID = uuid(8893)
const taskRole = (id: string, name: string, ...actions: string[]) => ({
  [ROLE_FILE(name)]: role(
    id,
    name,
    { scopeKind: "org" },
    {
      grants: [
        grant(
          [{ kind: "Document", name: "Task" }],
          ["read", "update", ...actions],
          "any"
        ),
      ],
    }
  ),
})
const handler = {
  layer: {
    "catalogs/Deal/Deal.meta.json": {
      publicRead: { role: "authenticated", published: true },
    },
    [ROLE_FILE("DealPublisher")]: role(
      DEAL_PUBLISHER_ID,
      "DealPublisher",
      { scopeKind: "org" },
      {
        grants: [
          grant(
            [{ kind: "Catalog", name: "Deal" }],
            ["read", "publish", "unpublish"],
            "any"
          ),
        ],
      }
    ),
    ...taskRole(TASK_POSTER_ID, "TaskPoster", "post"),
    ...taskRole(TASK_CHANGER_ID, "TaskChanger"),
    "event-subscriptions/DealParent/DealParent.meta.json": {
      id: uuid(8891),
      kind: "EventSubscription",
      name: "DealParent",
      physicalName: "deal_parent",
      sources: [{ kind: "Catalog", name: "Deal" }],
      event: "beforeWrite",
      handler: { schema: "public", name: "deal_parent" },
    },
  },
  sql: {
    "sql/public/deal-parent.sql":
      "CREATE FUNCTION public.deal_parent() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN NEW.parent_id := NEW.parent_id; RETURN NEW; END $$;",
  },
}

/** Модель версії, у якій одна функція замка вже є, а гілки `post` ще немає. */
async function withoutPostBranch(model: CompiledModel): Promise<CompiledModel> {
  const parse = await loadSqlParser()
  const post = /\n {2}ELSIF \$1 = 'post' THEN\n[\s\S]*?(?=\n {2}ELSE\n)/
  return {
    ...model,
    sqlUnits: model.sqlUnits.map((unit) =>
      unit.identity.includes("_lock(text,uuid,") && post.test(unit.sql)
        ? {
            ...unit,
            ...generatedUnit(unit.sql.replace(post, ""), "public", parse),
          }
        : unit
    ),
  }
}

/**
 * Модель ще давнішої версії платформи: замок мають лише документи з рухами,
 * дві функції з двома аргументами. Тіло — заглушка: план порівнює функції за
 * підписом і текстом, а не за поведінкою.
 */
async function previousVersion(model: CompiledModel): Promise<CompiledModel> {
  const parse = await loadSqlParser()
  const documents = new Set(
    model.catalogCommands.flatMap((c) =>
      c.posting === undefined ? [] : [c.objectId]
    )
  )
  const isLock = (identity: string) => identity.includes("_lock(text,uuid,")
  const old = model.sqlUnits.flatMap((unit) => {
    if (unit.class !== "function" || !isLock(unit.identity)) return []
    if (!documents.has(unit.ownerObjectId!)) return []
    const table = unit.name.replace(/_lock$/, "")
    return [`${table}_lock`, `${table}_mark_lock`].flatMap((name) =>
      [
        `CREATE OR REPLACE FUNCTION public.${name}(p_id uuid, p_expected_version bigint) RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ BEGIN RETURN NULL; END $$;`,
        ...executeGrants(`public.${name}(uuid, bigint)`, ["command"]),
      ].map((sql) => ({
        ...generatedUnit(sql, "public", parse),
        ownerObjectId: unit.ownerObjectId,
        module: unit.module,
        generator: unit.generator,
      }))
    )
  })
  return {
    ...model,
    sqlUnits: [...model.sqlUnits.filter((u) => !isLock(u.identity)), ...old],
    creationOrder: [
      ...model.creationOrder.filter(
        (n) => n.type !== "unit" || !isLock(n.identity)
      ),
      ...old.map(({ identity }) => ({ type: "unit" as const, identity })),
    ],
  }
}

interface Env {
  url: string
  model: CompiledModel
  owner: pg.Client
  actor: RuntimeActor
}

const target = heldResource<Env>(async (use) => {
  const { model, diagnostics } = await compile(
    withSql(
      policyDomain(
        markPropagationLayer(),
        markRuntimeLayer(),
        handler.layer,
        profileLayer()
      ),
      handler
    )
  )
  expect(diagnostics).toEqual([])
  await withModelTarget(await previousVersion(model!), async (url) => {
    const owner = await session(url)
    try {
      const actor = await seedRuntimeActor(owner, [
        MARK_KEEPER_ROLE_ID,
        DEAL_PUBLISHER_ID,
      ])
      await use({ url, model: model!, owner, actor })
    } finally {
      await owner.end()
    }
  })
})

let env: Env
let holder: pg.Client
let first: pg.Client
let second: pg.Client
beforeAll(async () => {
  env = await target.open()
  holder = await session(env.url)
  first = await session(env.url)
  second = await session(env.url)
}, 180_000)
afterAll(async () => {
  for (const client of [holder, first, second]) await client?.end()
  await target.close()
}, 60_000)

/** Кроки сесій, що ще можуть чекати, коли кейс упав. */
const running: Promise<unknown>[] = []
afterEach(async () => {
  for (const client of [holder, first, second])
    await client.query("ROLLBACK").catch(() => undefined)
  await Promise.allSettled(running.splice(0))
})

describe("<t>_lock after an update of the database from the previous version", () => {
  const lockFunctions = async () =>
    (
      await env.owner.query<{ fn: string }>(
        `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
          WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE '%\\_lock'
          ORDER BY 1`
      )
    ).rows.map((r) => r.fn)

  /** Таблиці, чий замок має гілку `post`. */
  const postLocks = async () =>
    (
      await env.owner.query<{ name: string }>(
        `SELECT p.proname AS name FROM pg_proc p
          WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE '%\\_lock'
            AND p.prosrc LIKE '%$1 = ''post'' THEN%'
          ORDER BY 1`
      )
    ).rows.map((r) => r.name)

  /** Після оновлення: по одній функції, лише роль команд, повторний план порожній. */
  const updated = async (model: CompiledModel) => {
    expect((await applyOn(env.url, model)).status).toBe("committed")
    expect(await lockFunctions()).toEqual(
      env.model.catalogCommands
        .map((c) => `${c.table.name}_lock(text,uuid,bigint,jsonb,text[])`)
        .sort()
    )
    const { rows } = await env.owner.query<{ role: string }>(
      `SELECT DISTINCT a.grantee::regrole::text AS role
         FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
        WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE '%\\_lock'
          AND a.grantee <> p.proowner`
    )
    expect(rows).toEqual([{ role: "simetra_command" }])
    expect((await planOn(env.url, model)).status).toBe("unchanged")
  }

  it("from two functions of a document: one function per object, no old overload", async () => {
    // Стан: база справді на попередній версії.
    expect(await lockFunctions()).toEqual(
      expect.arrayContaining([
        "task_lock(uuid,bigint)",
        "task_mark_lock(uuid,bigint)",
      ])
    )
    await updated(await withoutPostBranch(env.model))
    expect(await postLocks()).toEqual([])
  })

  it("from one function without a post branch: the same function takes a post, and its body is valid", async () => {
    await updated(env.model)
    expect(await postLocks()).toEqual(
      env.model.catalogCommands
        .flatMap((c) => (c.posting === undefined ? [] : [c.table.name]))
        .map((table) => `${table}_lock`)
        .sort()
    )
    // Розширення — лише на час перевірки: план побачив би в ньому чужий об'єкт.
    await first.query("BEGIN")
    const failed = await asStackSuperuser(first, async () => {
      await first.query(
        "CREATE EXTENSION IF NOT EXISTS plpgsql_check SCHEMA extensions"
      )
      return first.query<{ message: string }>(
        `SELECT c.message FROM extensions.plpgsql_check_function_tb('public.task_lock(text,uuid,bigint,jsonb,text[])'::regprocedure) c
          WHERE c.level = 'error'`
      )
    })
    expect(failed.rows).toEqual([])
  })
})

/**
 * Гілка `post` проти ядра `<doc>_post`: T3 кличе спершу замок, тож людина
 * дістає відповідь замка, і вона мусить бути відповіддю ядра.
 */
describe("<doc>_lock('post')", () => {
  let poster: string
  let changer: string
  /** `post` в одному призначенні, `update` — лише в іншому. */
  let split: string
  /** Контроль: та сама роль тенанта, але без дельти. */
  let custom: string
  let task: string
  let foreign: string
  /** Версія рядка `task` після вставки. */
  let current: string
  beforeAll(async () => {
    const { org } = env.actor
    poster = (await seedMember(env.owner, [org], [TASK_POSTER_ID])).user
    changer = (await seedMember(env.owner, [org], [TASK_CHANGER_ID])).user
    const apart = await seedMember(env.owner, [org], [TASK_CHANGER_ID])
    split = apart.user
    // Роль із `post` без `update` компілятор не пускає, тож `update` знімає
    // дельта ролі тенанта.
    const whole = await seedMember(env.owner, [org], [])
    custom = whole.user
    await seedUnderMaintenance(env.owner, async () => {
      for (const [member, denied] of [
        [apart.members[0], true],
        [whole.members[0], false],
      ] as const) {
        const roleId = randomUUID()
        await env.owner.query(
          "INSERT INTO public.org_roles (id, org_id, archetype) VALUES ($1, $2, $3)",
          [roleId, org, TASK_POSTER_ID]
        )
        if (denied)
          await env.owner.query(
            "INSERT INTO public.org_roles_delta (id, org_id, parent_id, line_number, object, action, extent, effect) VALUES ($1, $2, $3, 1, 'task', 'update', 'any', 'deny')",
            [randomUUID(), org, roleId]
          )
        await env.owner.query(
          "INSERT INTO public.org_role_assignments (id, org_id, subject, custom_role) VALUES ($1, $2, $3, $4)",
          [randomUUID(), org, member, roleId]
        )
      }
    })
    const other = await seedRuntimeActor(env.owner, [TASK_POSTER_ID])
    ;[task, foreign] = [randomUUID(), randomUUID()]
    await committed(env.owner, async () => {
      for (const [id, scope] of [
        [task, org],
        [foreign, other.org],
      ])
        await env.owner.query(
          "INSERT INTO public.task (id, org_id, date) VALUES ($1, $2, now())",
          [id, scope]
        )
    })
    const { rows } = await env.owner.query<{ version: string }>(
      "SELECT version::text AS version FROM public.task WHERE id = $1",
      [task]
    )
    current = rows[0]!.version
  })

  interface Call {
    user?: string
    id?: string
    version?: string | null
    values?: string
    action?: string
    context?: Partial<Record<"action" | "object" | "root", string>>
  }
  const LOCK = `SELECT public.task_lock($1::text, $2::uuid, $3::bigint, $4::jsonb, NULL) AS r`
  const contextOf = ({ id = task, action = "post", context }: Call) => ({
    action,
    object: "task",
    root: id,
    ...context,
  })
  /** Один виклик у власній транзакції сесії `first`; рядок чи відмова. */
  const ask = async (call: Call, sql: string, params: unknown[]) => {
    const { user = poster } = call
    const answered = await commandAs<{ r: string }>(
      first,
      claimsFor("user", user),
      contextOf(call) as Parameters<typeof commandAs>[2],
      sql,
      { params }
    )
    return "rows" in answered
      ? (JSON.parse(answered.rows[0]!.r) as Record<string, unknown>)
      : answered
  }
  const lock = (call: Call = {}) => {
    const { id = task, version = current, values = null, action } = call
    return ask(call, LOCK, [action ?? "post", id, version, values])
  }
  const kernel = (call: Call = {}) => {
    const { id = task, version = current } = call
    return ask(call, "SELECT public.task_post($1::uuid, $2::bigint) AS r", [
      id,
      version,
    ])
  }
  beforeEach(async () => {
    await first.query("BEGIN")
  })

  const NO_RIGHT = {
    code: "42501",
    message: "command.forbidden",
    detail: "no-right",
  }
  const CONTEXT = { code: "42501", message: "command.context", detail: "phase" }
  const invalid = (detail: string) => ({
    code: "22023",
    message: "command.invalid",
    detail,
  })

  it("takes the right to post; the right to change alone is not enough", async () => {
    expect(await lock()).toMatchObject({
      id: task,
      posted: false,
      version: current,
    })
    // Контроль: змінити той самий рядок `changer` може, проходить і замок.
    const updated = await ask(
      { user: changer, action: "update" },
      LOCK.replace("NULL)", "ARRAY['id', 'date'])"),
      ["update", task, current, null]
    )
    expect(updated).toMatchObject({ id: task, version: current })
    expect(await lock({ user: changer })).toEqual(NO_RIGHT)
  })

  it("post and update of two assignments do not add up: the lock and the kernel refuse alike", async () => {
    // Стан: роль тенанта без дельти дає `post`, а `update` людина має з іншої.
    expect(await lock({ user: custom })).toMatchObject({ id: task })
    expect(await kernel({ user: custom })).toMatchObject({ id: task })
    expect(
      await ask(
        { user: split, action: "update" },
        LOCK.replace("NULL)", "ARRAY['id', 'date'])"),
        ["update", task, current, null]
      )
    ).toMatchObject({ id: task, version: current })
    expect(await lock({ user: split })).toEqual(NO_RIGHT)
    expect(await kernel({ user: split })).toEqual(NO_RIGHT)
  })

  it.each<[string, () => Call, object | (() => object)]>([
    ["no right", () => ({ user: changer }), NO_RIGHT],
    // Версію людина без права не вгадує: права бракує раніше.
    [
      "no right and another version",
      () => ({ user: changer, version: "999" }),
      NO_RIGHT,
    ],
    ["a row of another tenant", () => ({ id: foreign }), NO_RIGHT],
    ["a row that does not exist", () => ({ id: randomUUID() }), NO_RIGHT],
    [
      "another version",
      () => ({ version: "999" }),
      () => ({
        code: "P0001",
        message: "command.conflict",
        detail: "version",
        hint: current,
      }),
    ],
    ["no version", () => ({ version: null }), invalid("p_expected_version")],
    [
      "the context of another action",
      () => ({ context: { action: "update" } }),
      CONTEXT,
    ],
    [
      "the context of another row",
      () => ({ context: { root: foreign } }),
      CONTEXT,
    ],
    [
      "the context of another object",
      () => ({ context: { object: "task_report" } }),
      CONTEXT,
    ],
  ])("refuses as the kernel does: %s", async (_, call, refusal) => {
    const same = call()
    const expected = typeof refusal === "function" ? refusal() : refusal
    expect(await lock(same)).toEqual(expected)
    expect(await kernel(same)).toEqual(expected)
  })

  it("refuses expected values: a post is judged by the version only", async () => {
    expect(await lock({ values: '{"date": null}' })).toEqual(
      invalid("p_expected_values")
    )
    expect(await lock({ values: '{"date": null}', version: null })).toEqual(
      invalid("p_expected_version")
    )
  })

  it.each([
    ["posted", "post", "document.posted"],
    ["deletion_mark", "markDeletion", "document.deletion-marked"],
  ])(
    "returns a row with %s: its state is judged by the kernel",
    async (column, action, message) => {
      await setLocalSetting(
        first,
        COMMAND_SETTING,
        JSON.stringify(contextOf({ action }))
      )
      const { rows } = await first.query<{ version: string }>(
        `UPDATE public.task SET ${column} = true WHERE id = $1 RETURNING version::text AS version`,
        [task]
      )
      const { version } = rows[0]!
      expect(await lock({ version })).toMatchObject({
        id: task,
        version,
        [column]: true,
      })
      expect(await kernel({ version })).toMatchObject({ message })
    }
  )

  // Слабший замок пройшов би повз, а силу піднімав би вже `UPDATE` ядра.
  it("waits for a foreign FOR KEY SHARE", async () => {
    await holder.query("BEGIN")
    await holder.query(
      "SELECT 1 FROM public.task WHERE id = $1 FOR KEY SHARE",
      [task]
    )
    await openCommand(second, poster, contextOf({}) as never)
    const { rows } = await second.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid"
    )
    const done = second.query<{ r: string }>(LOCK, [
      "post",
      task,
      current,
      null,
    ])
    running.push(done)
    await withObserver((observer) => waitForLock(observer, rows[0]!.pid))
    await holder.query("COMMIT")
    expect(JSON.parse((await done).rows[0]!.r)).toMatchObject({ id: task })
  })
})

/**
 * Три сесії: `holder` тримає рядок, дві інші стають у чергу навхрест, і лише
 * потім рядок відпускають. За замком іде ядро дії, як у команді: воно бере той
 * самий замок ієрархії, тож пропущений у `_lock` теж дав би `40P01`.
 */
describe("<t>_lock: the hierarchy lock comes before the row", () => {
  interface Step {
    table: "party" | "deal"
    action: string
    id: string
    /**
     * Зміна: значення полів до неї. Поля, а не версія: сусідня команда рядок
     * уже змінила, і відмова за версією сховала б, чим скінчилась зустріч.
     */
    fields?: Record<string, unknown>
    /** Виклик ядра одразу за замком, як його зробить T3. */
    kernel?: string
  }
  const versionOf = async ({ table, id }: Step) =>
    (
      await env.owner.query<{ v: string }>(
        `SELECT version::text AS v FROM public.${table} WHERE id = $1`,
        [id]
      )
    ).rows[0]!.v

  const context = (step: Step) => ({
    action: step.action,
    object: step.table,
    root: step.id,
  })
  const runStep = async (client: pg.Client, step: Step) => {
    const { table, action, id, fields, kernel } = step
    const version = fields === undefined ? await versionOf(step) : null
    await client.query(
      `SELECT public.${table}_lock($1::text, $2::uuid, $3::bigint, $4::jsonb, $5::text[])`,
      [
        action,
        id,
        version,
        fields === undefined ? null : JSON.stringify(fields),
        fields === undefined ? null : ["id", ...Object.keys(fields)],
      ]
    )
    if (kernel !== undefined)
      await client.query(`SELECT public.${kernel}`, [id, version])
  }

  /** Кроки однієї транзакції сесії; відмова — результат. */
  async function command(client: pg.Client, steps: readonly Step[]) {
    await openCommand(client, env.actor.user, context(steps[0]!))
    const { rows } = await client.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid"
    )
    const done = failureOf(
      (async () => {
        for (const step of steps) {
          await client.query("SELECT set_config('simetra.command', $1, true)", [
            JSON.stringify(context(step)),
          ])
          await runStep(client, step)
        }
        await client.query("COMMIT")
      })()
    )
    running.push(done)
    // Кожна сесія справді чекає: інакше кейс не довів би нічого.
    await withObserver((observer) => waitForLock(observer, rows[0]!.pid))
    // Обіцянка в об'єкті: `await` інакше дочекався б самого кроку.
    return { done }
  }

  async function meet(
    held: Step,
    one: readonly Step[],
    two: readonly Step[]
  ): Promise<unknown[]> {
    await holder.query("BEGIN")
    await holder.query(
      `SELECT 1 FROM public.${held.table} WHERE id = $1 FOR NO KEY UPDATE`,
      [held.id]
    )
    const a = await command(first, one)
    const b = await command(second, two)
    await holder.query("COMMIT")
    return Promise.all([a.done, b.done])
  }

  async function seed() {
    const [group, deal] = [randomUUID(), randomUUID()]
    await committed(env.owner, async () => {
      await env.owner.query(
        "INSERT INTO public.party (id, org_id, is_folder) VALUES ($1, $2, true)",
        [group, env.actor.org]
      )
      await env.owner.query(
        "INSERT INTO public.deal (id, org_id, owner_type, owner_id) VALUES ($1, $2, 'party', $3)",
        [deal, env.actor.org, group]
      )
    })
    return { group, deal }
  }

  it("a mark of a group next to a move in the tree below it", async () => {
    const { group, deal } = await seed()
    const mark: Step = {
      table: "party",
      action: "markDeletion",
      id: group,
      kernel: "party_mark_deletion($1::uuid, $2::bigint, true)",
    }
    const move: Step = {
      table: "deal",
      action: "update",
      id: deal,
      fields: { parent_id: null },
    }
    const edit: Step = {
      table: "party",
      action: "update",
      id: group,
      fields: { description: "" },
    }
    expect(await meet(mark, [mark], [move, edit])).toEqual([
      undefined,
      undefined,
    ])
  })

  it.each(["publish", "unpublish"])(
    "%s of a row whose parent a handler may assign, next to its update",
    async (action) => {
      const { deal } = await seed()
      const transition: Step = {
        table: "deal",
        action,
        id: deal,
        kernel: `deal_${action}($1::uuid, $2::bigint)`,
      }
      const edit: Step = {
        table: "deal",
        action: "update",
        id: deal,
        fields: { description: "" },
      }
      expect(await meet(transition, [transition], [edit])).toEqual([
        undefined,
        undefined,
      ])
    }
  )
})
