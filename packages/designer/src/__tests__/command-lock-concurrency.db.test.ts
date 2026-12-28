import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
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
  markPropagationLayer,
  markRuntimeLayer,
  policyDomain,
  profileLayer,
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
  seedRuntimeActor,
  withModelTarget,
  type RuntimeActor,
} from "./support/db"

/**
 * `<t>_lock` між сесіями й після оновлення бази (ADR-0204). Порядок замків і
 * склад функцій схеми видно лише в Postgres: перший — між з'єднаннями над
 * закоміченими даними, другий — після плану над попередньою версією.
 *
 * Модель одна: `Party` — дерево груп, `Deal` — дерево під нею. `Deal`
 * публікується, а його обробник може присвоїти батька, тож замок ієрархії
 * бере кожна дія над ним.
 */

const DEAL_PUBLISHER_ID = uuid(8890)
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

/**
 * Модель попередньої версії платформи: замок мають лише документи з рухами,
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

  it("leaves one function per object, no old overload and nothing to plan again", async () => {
    // Стан: база справді на попередній версії.
    expect(await lockFunctions()).toEqual(
      expect.arrayContaining([
        "task_lock(uuid,bigint)",
        "task_mark_lock(uuid,bigint)",
      ])
    )
    expect((await applyOn(env.url, env.model)).status).toBe("committed")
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
    expect((await planOn(env.url, env.model)).status).toBe("unchanged")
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
