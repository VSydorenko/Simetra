import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_SETTING,
  PLATFORM_ROLES,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  RIGHTS_MAINTENANCE_SETTING,
  SESSION_CLAIMS_SETTING,
  quoteIdent,
} from "simetra/model"
import {
  CHECKLIST_TABLE,
  GLOBAL_ADMIN_ID,
  GLOBAL_CAPPED_ID,
  GLOBAL_RIGHTS_ADMIN_ID,
  GLOBAL_RIGHTS_ONLY_ID,
  GLOBAL_USERS_READER_ID,
  ORG_ASSIGNMENTS_FILE,
  ORG_ADMIN_ID,
  ORG_CAPPED_ID,
  ORG_CAPPED_PAIR_ID,
  PROJECT_CAPPED_ID,
  PROJECT_READER_ID,
  PROJECT_WRITER_ID,
  REASSIGN_ACTION_ID,
  REGION_DIMENSION_ID,
  ROLE_FILE,
  SUPPORT_ID,
  TASK_EDITOR_ID,
  TASK_VIEWER_ID,
  TASK_WRITER_ID,
  TENANT_OWNER_ID,
  adminRoles,
  cappedRoles,
  compileRights,
  globalRightsAdmins,
  policyDomain,
  tenantSelfService,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import { identityGrantSql } from "../../src/schema/apply/postgres-cluster"
import { authLoginRole, signUp } from "./auth"
import {
  asSessionLogin,
  asStackSuperuser,
  commandAs,
  commandSteps,
  queryAs,
  restoreOwnerRole,
  testRoleFor,
  testRoleName,
  withRollback,
  type Refusal,
  setLocalSetting,
  claimsFor,
  superuserClient,
  waitForLock,
} from "./connection"
import {
  OUTSIDE_COLUMN,
  OUTSIDE_MARK,
  addOutsideColumn,
} from "./outside-column.support"
import { ownerLoginModel, probe, seedProbes } from "./rights-guards.support"
import { taggedModelDatabase } from "./tagged-model-database"
import {
  assignmentRow,
  closureRights,
  describeTransaction,
  inMaintenance,
  insert,
  insertOrphan,
  orgDeltaRow,
  profileLayer,
  seedAdministration,
  type Delta,
  type Seed,
  deploy,
} from "./rights-seed"

/**
 * Відкладені тригери прав, журнал і версії перевіряє Postgres на справжніх
 * рядках: SQL-компіляція не доводить ані порядок операторів, ані знімок на
 * COMMIT, ані поведінку при відмові. Усі кейси опису ділять одне розгортання.
 */

type Result = { rows?: pg.QueryResultRow[] } | Refusal
const isRefusal = (value: Result): value is Refusal => "code" in value
const refusal = (value: Result, detail: string) => {
  expect(value).toMatchObject({ code: "42501", detail })
}
const success = (value: Result) => {
  if (isRefusal(value))
    throw new Error(`${value.code}: ${value.detail ?? value.message}`)
}
/** Успіх, що справді змінив рядок: RLS, що сховала рядок, дала б «успіх» без запису. */
const changed = (value: Result) => {
  success(value)
  expect((value as { rows: pg.QueryResultRow[] }).rows).toHaveLength(1)
}
const ZERO = "00000000-0000-0000-0000-000000000000"
/**
 * Відмова тригера ключа (`docs/architecture/rights-administration.md`
 * «Ролі, дельти й рядки членства»): та сама форма, що в тригера ефектів.
 */
const KEY_REFUSAL = {
  code: "42501",
  message: "command.forbidden",
  detail: "effect",
  column: "id",
}
const PENDING_ROWS =
  "SELECT count(*)::int AS n FROM simetra.rights_tx_pending WHERE xid = txid_current()"
/**
 * Знімок живе до кінця транзакції (`docs/architecture/rights-administration.md`
 * «Знімок прав актора»): черга порожня, а заголовок прав лишається.
 */
const RIGHTS_HEADERS =
  "SELECT count(*)::int AS n FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights'"

describe("rights administration guards", () => {
  const tx = describeTransaction()
  let ids: Seed = {}
  const key = (name: string) => {
    // Невідомий ключ дав би `NULL` замість id — і зелений кейс без причини
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  /** Ключ засіву або вже готовий uuid (id нового рядка). */
  const idOf = (name: string) =>
    /^[0-9a-f-]{36}$/.test(name) ? name : key(name)
  const sql = (source: string) =>
    source.replace(/\{([^}]+)\}/g, (_, name: string) => `'${key(name)}'`)
  const claims = (user: string) => claimsFor("user", key(user))
  /**
   * Команда пише лише свій кореневий рядок і його ТЧ
   * (`docs/architecture/rights.md` «Політики запису й ядро команди»), тож
   * корінь контексту — id рядка, а не скоуп; `after` завершує її відкладену
   * перевірку в межах транзакції опису.
   */
  const command = (
    user: string,
    [action, object, root]: [string, string, string],
    statement: string,
    after = "SET CONSTRAINTS ALL IMMEDIATE"
  ) =>
    commandAs(
      tx.client(),
      claims(user),
      { action, object, root: idOf(root) },
      sql(statement),
      { after: sql(after) }
    )
  const admin = (object: string, root: string): [string, string, string] => [
    "administerRights",
    object,
    root,
  ]
  const owner = async (
    statement: string,
    maintenance = false
  ): Promise<Result> => {
    const client = tx.client()
    await client.query("SAVEPOINT owner_probe")
    try {
      const run = (): Promise<pg.QueryResult | pg.QueryResult[]> =>
        client.query(sql(statement))
      const result = maintenance
        ? await inMaintenance(client, run)
        : await run()
      // Поза `inMaintenance`: режим черга запам'ятала, а `SET CONSTRAINTS`
      // у відпущеній точці збереження помічника пережив би відкат цієї
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      // Кілька операторів одним запитом дають масив: рядки — останнього.
      return { rows: Array.isArray(result) ? result.at(-1)!.rows : result.rows }
    } catch (error) {
      if (!(error instanceof pg.DatabaseError)) throw error
      return {
        code: error.code ?? "",
        message: error.message,
        detail: error.detail,
        column: error.column,
      }
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT owner_probe")
    }
  }
  /** Контекст команди для наступних операторів кроку. */
  const context = (client: pg.Client, [action, object, root]: string[]) =>
    setLocalSetting(
      client,
      COMMAND_SETTING,
      JSON.stringify({ action, object, root: idOf(root!) })
    )
  /**
   * Кроки однієї команди. `asOwner` лишає власника таблиць: RLS його не
   * обмежує, а тригери прав і ефектів судять оператор так само — для
   * конфігурацій, яких політики не відкривають (захист у глибину).
   */
  const inCommand = async (
    user: string,
    first: [string, string, string],
    steps: (client: pg.Client) => Promise<void>,
    asOwner = false
  ): Promise<Result> => {
    const client = tx.client()
    await client.query("SAVEPOINT guard_command")
    try {
      await setLocalSetting(
        client,
        SESSION_CLAIMS_SETTING,
        JSON.stringify(claims(user))
      )
      await context(client, first)
      if (!asOwner)
        await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
      await steps(client)
      return { rows: [] }
    } catch (error) {
      if (!(error instanceof pg.DatabaseError)) throw error
      return {
        code: error.code ?? "",
        message: error.message,
        detail: error.detail,
        column: error.column,
      }
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT guard_command")
    }
  }
  const assignSql = (id: string, archetype: string, subject = "target@A") =>
    `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ('${id}', {A}, {${subject}}, '${archetype}')`

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        writeRoles(),
        adminRoles(),
        globalRightsAdmins(),
        cappedRoles(),
        profileLayer(),
        // Без автонумерації: кейси переносять призначення між скоупами, а номер
        // унікальний у межах скоупу — перенесене призначення зіткнулося б з
        // номером призначення нового скоупу. Нумерацію ці кейси не судять.
        { [ORG_ASSIGNMENTS_FILE]: { numbering: { autonumber: false } } }
      )
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${PLATFORM_ROLES.command}`
    )
    ids = await seedAdministration(client)
    // Відкладені ключі засіву перевіряються зараз: кейси починають з порожньої черги
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  // Той самий результат звіряє snake_case-опис (`snake-case.db.test.ts`).
  it("rights_mine reads custom roles and their deltas", async () => {
    expect(await closureRights(tx.client(), ids)).toEqual([
      "task|read|dimension",
      "task|read|own",
    ])
  })

  // Призначення собі, чужому й у контейнер судить той самий ⊆; контейнерна
  // гілка покриття окрема, тож кожна форма має свій кейс.
  it.each([
    ["self-assign", "admin@A", ORG_ADMIN_ID, null],
    ["escalation-assign", "target@A", TASK_EDITOR_ID, null],
    ["container-assign", "target@A", PROJECT_WRITER_ID, "P1"],
  ])(
    "%s refuses uncovered grants on COMMIT",
    async (_, subject, archetype, container) => {
      const id = randomUUID()
      refusal(
        await command(
          "admin",
          admin("org_role_assignments", id),
          container === null
            ? assignSql(id, archetype, subject)
            : `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype, container) VALUES ('${id}', {A}, {${subject}}, '${archetype}', {${container}})`
        ),
        "escalation"
      )
    }
  )

  it.each([
    ["assign-covered", TASK_VIEWER_ID, null],
    ["container-covered", PROJECT_READER_ID, "P1"],
  ])("%s accepts covered rights", async (_, archetype, container) => {
    const id = randomUUID()
    const columns = container === null ? "" : ", container"
    const value = container === null ? "" : `, {${container}}`
    success(
      await command(
        "admin",
        admin("org_role_assignments", id),
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype${columns}) VALUES ('${id}', {A}, {target@A}, '${archetype}'${value})`
      )
    )
  })

  it.each([
    [
      "self-held-role-delta",
      "admin",
      admin("org_roles", "heldCustom"),
      "INSERT INTO public.org_roles_delta (id, org_id, parent_id, line_number, object, action, extent, effect) VALUES (gen_random_uuid(), {A}, {heldCustom}, 1, 'task', 'update', 'any', 'allow')",
      "escalation",
    ],
    [
      "escalation-closure",
      "admin",
      admin("org_roles", "closureCustom"),
      "DELETE FROM public.org_roles_delta WHERE parent_id = {closureCustom} AND effect = 'deny'",
      "escalation",
    ],
    [
      "container-move",
      "admin",
      admin("org_role_assignments", "moveRole"),
      "UPDATE public.org_role_assignments SET container = {P2} WHERE id = {moveRole}",
      "escalation",
    ],
    [
      "role-in-use",
      "root",
      admin("org_roles", "inUseCustom"),
      "UPDATE public.org_roles SET deletion_mark = true WHERE id = {inUseCustom}",
      "role-in-use",
    ],
    [
      "last-single",
      "bAdmin",
      admin("org_role_assignments", "bRole"),
      "UPDATE public.org_role_assignments SET deletion_mark = true WHERE id = {bRole}",
      "last-full-access",
    ],
  ] as const)(
    "%s enforces deferred guard",
    async (_, actor, context, statement, detail) => {
      refusal(await command(actor, [...context], statement), detail)
    }
  )

  it("cross-scope: fullAccess in another tenant does not cover a grant here", async () => {
    const here = randomUUID()
    refusal(
      await command(
        "bAdmin",
        admin("org_role_assignments", here),
        assignSql(here, ORG_ADMIN_ID, "bAdmin@A")
      ),
      "escalation"
    )
    // Контроль: той самий знімок покриває приріст у тенанті повного доступу.
    const there = randomUUID()
    changed(
      await command(
        "bAdmin",
        admin("org_role_assignments", there),
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ('${there}', {B}, {bAdmin@B}, '${TASK_EDITOR_ID}') RETURNING id`
      )
    )
  })
  it.each([
    [
      "restore-marked-assignment",
      "admin",
      "org_role_assignments",
      "markedRole",
    ],
    ["restore-marked-role", "viewer", "org_roles", "markedCustom"],
  ])(
    "%s: un-marking is a full increment, covered only by fullAccess",
    async (_, actor, table, row) => {
      const restore = `UPDATE public.${table} SET deletion_mark = false WHERE id = {${row}} RETURNING id`
      refusal(await command(actor, admin(table, row), restore), "escalation")
      changed(await command("root", admin(table, row), restore))
    }
  )
  it("the same closure is covered by TaskEditor", async () => {
    changed(
      await command(
        "editor",
        admin("org_roles", "closureCustom"),
        "DELETE FROM public.org_roles_delta WHERE parent_id = {closureCustom} AND effect = 'deny' RETURNING id"
      )
    )
  })
  // Гілка `global` покриття приросту: глобальний рядок покриває лише
  // глобальне право актора на початку, а скоупні права й інші гілки — ні.
  // Без `fullAccess`: носій покрив би приріст сам, і гілка лишилася б
  // неперевіреною. DB, бо покриття рахує тригер COMMIT над кешем початку.
  it("judges a global grant by the global rights at the start", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT global_grant")
    try {
      for (const [user, archetype] of [
        ["gRightsAdmin", GLOBAL_RIGHTS_ADMIN_ID],
        ["gRightsOnly", GLOBAL_RIGHTS_ONLY_ID],
      ] as const) {
        ids[user] = await signUp(client)
        // Членство в A — щоб актор бачив користувача, якому призначає роль.
        await insert(client, "org_member", {
          id: randomUUID(),
          org_id: key("A"),
          user_id: ids[user],
        })
        await insert(
          client,
          "global_role_assignments",
          assignmentRow(ids[user]!, { archetype })
        )
      }
      const grantTo = (actor: string) => {
        const id = randomUUID()
        return command(
          actor,
          admin("global_role_assignments", id),
          `INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ('${id}', {target}, '${GLOBAL_USERS_READER_ID}') RETURNING id`
        )
      }
      changed(await grantTo("gRightsAdmin"))
      // Контроль: той самий приріст без глобального права на початку.
      refusal(await grantTo("gRightsOnly"), "escalation")
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT global_grant")
      delete ids.gRightsAdmin
      delete ids.gRightsOnly
    }
  })
  // Права початку на COMMIT рахуються з входів знімка, а не з живих
  // таблиць: актор, що зняв власну роль після призначення, покриває
  // призначення правами, з якими почав транзакцію.
  it("computes the commit cache from the snapshot inputs", async () => {
    const steps = (actor: string, ownRole: string) => {
      const id = randomUUID()
      const [action, object] = admin("org_role_assignments", id)
      return commandSteps(
        tx.client(),
        claims(actor),
        [
          {
            context: { action, object, root: id },
            sql: sql(assignSql(id, TASK_EDITOR_ID)),
          },
          {
            context: { action, object, root: key(ownRole) },
            sql: sql(
              `UPDATE public.org_role_assignments SET deletion_mark = true WHERE id = {${ownRole}}`
            ),
          },
        ],
        { immediate: true }
      )
    }
    // `editor` почав з TaskEditor і зняв його вже після призначення.
    const covered = await steps("editor", "editorRole")
    expect(covered.refusal).toBeUndefined()
    expect(
      covered.completed.map((c) => (c as pg.QueryResult).rowCount)
    ).toEqual([1, 1])
    // Контроль: без TaskEditor на початку та сама пара кроків — приріст.
    const uncovered = await steps("admin", "heldRole")
    expect(uncovered.completed).toHaveLength(2)
    expect(uncovered.refusal).toMatchObject({
      code: "42501",
      detail: "escalation",
    })
  })

  it("fullAccess exempts an actor and removing one of two carriers succeeds", async () => {
    const id = randomUUID()
    success(
      await command(
        "root",
        admin("org_role_assignments", id),
        assignSql(id, TASK_EDITOR_ID)
      )
    )
    changed(
      await command(
        "root",
        admin("org_role_assignments", "root2Role"),
        "UPDATE public.org_role_assignments SET deletion_mark = true WHERE id = {root2Role} RETURNING id"
      )
    )
  })
  it("a marked unused custom role is accepted", async () => {
    changed(
      await command(
        "root",
        admin("org_roles", "unusedCustom"),
        "UPDATE public.org_roles SET deletion_mark = true WHERE id = {unusedCustom} RETURNING id"
      )
    )
  })

  // Дельта поза доменом рівня архетипу мовчки не діє, тож
  // COMMIT її відмовляє (`docs/architecture/rights-administration.md`
  // «Ролі, дельти й рядки членства»). Домен — дані функцій прав, а не форма
  // рядка: чи з'єднується рядок з `rights_roles()` і `rights_domain()`, вирішує
  // Postgres над розгорнутими функціями.
  describe("a custom role delta stays in the domain of its level", () => {
    const deltaSql = (
      role: string,
      line: number,
      [effect, object, action, extent, dimension]: Delta
    ) =>
      `INSERT INTO public.org_roles_delta (id, org_id, parent_id, line_number, object, action, extent, effect, dimension) VALUES (gen_random_uuid(), {A}, ${role}, ${line}, '${object}', '${action}', '${extent}', '${effect}', ${dimension === undefined ? "NULL" : `'${dimension}'`})`
    const roleSql = (role: string, archetype: string) =>
      `INSERT INTO public.org_roles (id, org_id, archetype) VALUES ('${role}', {A}, '${archetype}')`
    const OWN_REGION: Delta = ["deny", "region", "read", "own"]
    const TASK_COMMENT: Delta = ["allow", "task_comment", "read", "any"]
    /**
     * Роль, записана до цієї транзакції. Засів опису — та сама транзакція, тож
     * його рядки мають журнал цієї транзакції й судилися б як змінені;
     * `insertOrphan` журналу не пише — як рядки з попередніх транзакцій.
     */
    const priorRole = async (
      archetype: string,
      deltas: Delta[],
      body: (role: string) => Promise<void>,
      deletionMark = false
    ) => {
      const client = tx.client()
      const role = randomUUID()
      await client.query("SAVEPOINT prior_role")
      try {
        await insertOrphan(client, "org_roles", {
          id: role,
          org_id: key("A"),
          archetype,
          deletion_mark: deletionMark,
        })
        for (const [i, delta] of deltas.entries())
          await insertOrphan(
            client,
            "org_roles_delta",
            orgDeltaRow(key("A"), role, i + 1, delta)
          )
        await body(role)
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT prior_role")
        // Відкіт до точки лишає її живою: без RELEASE вкладений виклик
        // перекрив б ім'я, і зовнішній finally відкотив би до внутрішньої
        // точки — засів зовнішньої ролі протік би в решту транзакції.
        await client.query("RELEASE SAVEPOINT prior_role")
      }
    }

    it.each([
      [
        "a custom action id in a non-canonical form",
        TASK_WRITER_ID,
        ["deny", "task", REASSIGN_ACTION_ID.replaceAll("-", ""), "any"],
      ],
      [
        "an action with a typo",
        TASK_EDITOR_ID,
        ["deny", "task", "reed", "any"],
      ],
      ["own on an object without ownership", TASK_EDITOR_ID, OWN_REGION],
      [
        "an archetype unknown to rights_roles",
        randomUUID(),
        ["deny", "task", "read", "any"],
      ],
      [
        "a global archetype in the org catalog",
        SUPPORT_ID,
        ["allow", "announcement", "read", "any"],
      ],
    ] as [string, string, Delta][])(
      "refuses %s",
      async (_, archetype, delta) => {
        const role = randomUUID()
        refusal(
          await command(
            "root",
            admin("org_roles", role),
            `${roleSql(role, archetype)}; ${deltaSql(`'${role}'`, 1, delta)}`
          ),
          "delta-domain"
        )
      }
    )

    it("a canonical custom action id passes and its deny takes the right away", async () => {
      const role = randomUUID()
      const assignment = randomUUID()
      let actions: string[] = []
      success(
        await inCommand(
          "root",
          admin("org_roles", role),
          async (client) => {
            await client.query(
              sql(
                `${roleSql(role, TASK_WRITER_ID)}; ${deltaSql(`'${role}'`, 1, ["deny", "task", REASSIGN_ACTION_ID, "any"])}`
              )
            )
            await context(client, admin("org_role_assignments", assignment))
            await client.query(
              sql(
                `INSERT INTO public.org_role_assignments (id, org_id, subject, custom_role) VALUES ('${assignment}', {A}, {other@A}, '${role}')`
              )
            )
            await client.query("SET CONSTRAINTS ALL IMMEDIATE")
            // Права `other` — живим варіантом аналізу за параметром
            // користувача: транзакцію закріплено за `root` першим знімком,
            // і claims `other` у ній дали б порожні факти.
            const mine = await client.query<{ v: string[] }>(
              "SELECT coalesce(array_agg(DISTINCT m.action || '|' || m.extent), '{}') AS v FROM simetra.rights_detail_of($1) m WHERE m.object = 'task'",
              [key("other")]
            )
            actions = mine.rows[0]!.v
          },
          true
        )
      )
      // `read` — доказ, що призначення діє; `reassign any` архетипу знято
      // `deny` (похідні обсяги `deny` того самого обсягу не знімає).
      expect(actions).toContain("read|any")
      expect(actions).toContain(`${REASSIGN_ACTION_ID}|own`)
      expect(actions).not.toContain(`${REASSIGN_ACTION_ID}|any`)
    })

    it("refuses an out-of-domain delta inserted into a marked role", async () => {
      refusal(
        await command(
          "root",
          admin("org_roles", "markedCustom"),
          deltaSql("{markedCustom}", 1, OWN_REGION)
        ),
        "delta-domain"
      )
    })

    it("refuses an archetype change that leaves a marked role's deltas out of the domain", async () => {
      await priorRole(
        TASK_EDITOR_ID,
        [TASK_COMMENT],
        async (role) => {
          refusal(
            await command(
              "root",
              admin("org_roles", role),
              `UPDATE public.org_roles SET archetype = '${PROJECT_WRITER_ID}' WHERE id = '${role}'`
            ),
            "delta-domain"
          )
        },
        true
      )
    })

    // `task_comment read any` — у домені `org`, але не контейнерного рівня.
    it("judges every delta of a role whose archetype changes level", async () => {
      await priorRole(TASK_EDITOR_ID, [TASK_COMMENT], async (role) => {
        const archetype = (id: string) =>
          command(
            "root",
            admin("org_roles", role),
            `UPDATE public.org_roles SET archetype = '${id}' WHERE id = '${role}'`
          )
        refusal(await archetype(PROJECT_WRITER_ID), "delta-domain")
        success(await archetype(TASK_VIEWER_ID))
      })
    })

    // Каскад FK ТЧ видаляє дельти разом з роллю, тож перевставка тим самим
    // id сиріт не лишає.
    it("reinserting a role in one statement drops its deltas by cascade", async () => {
      await priorRole(TASK_EDITOR_ID, [TASK_COMMENT], async (role) => {
        success(
          await command(
            "root",
            admin("org_roles", role),
            `WITH d AS (DELETE FROM public.org_roles WHERE id = '${role}' RETURNING id, org_id) INSERT INTO public.org_roles (id, org_id, archetype) SELECT id, org_id, '${PROJECT_WRITER_ID}' FROM d`
          )
        )
      })
    })

    it("refuses moving an out-of-domain delta to another role", async () => {
      await priorRole(TASK_VIEWER_ID, [OWN_REGION], async (role) => {
        await priorRole(TASK_VIEWER_ID, [], async (target) => {
          refusal(
            await owner(
              `UPDATE public.org_roles_delta SET parent_id = '${target}' WHERE parent_id = '${role}'`,
              true
            ),
            "delta-domain"
          )
        })
      })
    })

    // Сирота від зміни коду не блокує непов'язаних операцій з роллю: судиться
    // лише змінене в транзакції.
    it.each([
      [
        "deleting the orphan",
        false,
        (role: string) =>
          `DELETE FROM public.org_roles_delta WHERE parent_id = '${role}'`,
      ],
      [
        "assigning the role",
        false,
        (role: string, id: string) =>
          `INSERT INTO public.org_role_assignments (id, org_id, subject, custom_role) VALUES ('${id}', {A}, {target@A}, '${role}')`,
      ],
      [
        "marking the role",
        false,
        (role: string) =>
          `UPDATE public.org_roles SET deletion_mark = true WHERE id = '${role}'`,
      ],
      [
        "renaming the role",
        false,
        (role: string) =>
          `UPDATE public.org_roles SET description = 'renamed' WHERE id = '${role}'`,
      ],
      // Перший образ транзакції — той самий архетип: A→B→A не зміна.
      [
        "changing the archetype back within one transaction",
        false,
        (role: string) =>
          `UPDATE public.org_roles SET archetype = '${TASK_EDITOR_ID}' WHERE id = '${role}'; UPDATE public.org_roles SET archetype = '${TASK_VIEWER_ID}' WHERE id = '${role}'`,
      ],
      [
        "unmarking the role",
        true,
        (role: string) =>
          `UPDATE public.org_roles SET deletion_mark = false WHERE id = '${role}'`,
      ],
    ] as const)(
      "an orphan delta does not block %s",
      async (_, marked, statement) => {
        await priorRole(
          TASK_VIEWER_ID,
          [OWN_REGION],
          async (role) => {
            // Корінь команди — нове призначення або сама роль.
            const id = randomUUID()
            const write = statement(role, id)
            const object = write.includes("org_role_assignments")
              ? "org_role_assignments"
              : "org_roles"
            success(
              await command(
                "root",
                admin(object, object === "org_roles" ? role : id),
                write
              )
            )
          },
          marked
        )
      }
    )

    it("refuses an out-of-domain delta in maintenance mode", async () => {
      await priorRole(TASK_VIEWER_ID, [], async (role) => {
        refusal(
          await owner(deltaSql(`'${role}'`, 1, OWN_REGION), true),
          "delta-domain"
        )
      })
    })
  })

  it("no-context refuses the owner but maintenance writes and journals", async () => {
    refusal(
      await owner(assignSql(randomUUID(), TASK_VIEWER_ID)),
      "rights-context"
    )
    const client = tx.client()
    await client.query("SAVEPOINT maintenance_journal")
    try {
      const id = randomUUID()
      await inMaintenance(client, () =>
        client.query(sql(assignSql(id, TASK_VIEWER_ID)))
      )
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      const { rows } = await client.query<{
        actor: string | null
        reason: string
      }>(
        "SELECT actor, reason FROM simetra.rights_journal WHERE row_id = $1 ORDER BY seq DESC LIMIT 1",
        [id]
      )
      expect(rows).toEqual([{ actor: null, reason: "maintenance" }])
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT maintenance_journal")
    }
    refusal(
      await owner(
        "UPDATE public.org_role_assignments SET deletion_mark = true WHERE id = {bRole}",
        true
      ),
      "last-full-access"
    )
  })
  it("the maintenance seed is part of the baseline", async () => {
    changed(
      await command(
        "viewer",
        admin("org_roles", "baselineCustom"),
        'UPDATE public.org_roles SET "order" = 5 WHERE id = {baselineCustom} RETURNING id'
      )
    )
  })
  // Команда пише роль і її `deny` окремими операторами: проміжний стан дав би
  // хибну ескалацію, тож судиться результат транзакції.
  it("creating a role and a deny in separate statements is judged on the final state", async () => {
    const role = randomUUID()
    const denied =
      ["any", "own"]
        .map(
          (extent, i) =>
            `INSERT INTO public.org_roles_delta (id, org_id, parent_id, line_number, object, action, extent, effect) VALUES (gen_random_uuid(), {A}, '${role}', ${i + 1}, 'task', 'update', '${extent}', 'deny')`
        )
        .join("; ") +
      `; INSERT INTO public.org_roles_delta (id, org_id, parent_id, line_number, object, action, extent, effect, dimension) VALUES (gen_random_uuid(), {A}, '${role}', 3, 'task', 'update', 'dimension', 'deny', '${REGION_DIMENSION_ID}')`
    const statement = `INSERT INTO public.org_roles (id, org_id, archetype) VALUES ('${role}', {A}, '${TASK_EDITOR_ID}'); ${denied}`
    success(await command("viewer", admin("org_roles", role), statement))
    const bare = randomUUID()
    refusal(
      await command(
        "viewer",
        admin("org_roles", bare),
        `INSERT INTO public.org_roles (id, org_id, archetype) VALUES ('${bare}', {A}, '${TASK_EDITOR_ID}')`
      ),
      "escalation"
    )
  })
  // Видалення кореня тенанта знімає й останнього носія: скоупу вже немає, і
  // відмова `last-full-access` була б хибною.
  it("deleting the tenant root removes its last carrier without a false alarm", async () => {
    success(
      await owner(
        "DELETE FROM public.org_role_assignments WHERE id = {cRole}; DELETE FROM public.org_member WHERE id = {cAdmin@C}; DELETE FROM public.organization WHERE id = {C}",
        true
      )
    )
  })
  // Один оператор режиму обслуговування переносить призначення між
  // скоупами — старий і новий образи дають той самий ключ `assignment`, а два
  // старі рядки — по ключу `holders` свого скоупу; без зведення ключів
  // `ON CONFLICT` зачепив би рядок черги двічі (`21000`).
  it("a maintenance move across scopes checks the holders of every old scope", async () => {
    const swap =
      "UPDATE public.org_role_assignments SET org_id = CASE id WHEN {bRole} THEN {A}::uuid ELSE {B}::uuid END, subject = CASE id WHEN {bRole} THEN {bAdmin@A}::uuid ELSE {bAdmin@B}::uuid END WHERE id IN ({bRole}, {root2Role})"
    const client = tx.client()
    await client.query("SAVEPOINT scope_move")
    try {
      await inMaintenance(client, () => client.query(sql(swap)))
      const { rows } = await client.query<{ key: string }>(
        "SELECT key::text FROM simetra.rights_tx_pending WHERE xid = txid_current() AND kind = 'holders'"
      )
      expect(rows.map((row) => row.key).sort()).toEqual(
        [key("A"), key("B")].sort()
      )
      // Обидва скоупи лишаються з носієм — перевірка на COMMIT проходить
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT scope_move")
    }
    // Перенесення єдиного носія B лишає B без носія — ключ старого скоупу
    refusal(
      await owner(
        "UPDATE public.org_role_assignments SET org_id = {A}, subject = {bAdmin@A} WHERE id = {bRole}",
        true
      ),
      "last-full-access"
    )
  })
  // Підміна користувача в членстві з призначенням підробила б носія прав.
  it.each([
    ["member-repoint", "target@A", "outsider"],
    ["member-repoint-invite", "invite@A", "outsider"],
  ])("%s cannot forge an assigned member", async (_, row, user) => {
    refusal(
      await command(
        "memberEditor",
        ["update", "org_member", row],
        `UPDATE public.org_member SET user_id = {${user}} WHERE id = {${row}}`
      ),
      "effect"
    )
  })
  // Чинний учасник уже має рядок у скоупі: самоприйняття запрошеного рядка
  // Postgres відхиляє ключем UNIQUE (скоуп, користувач) членства ще до
  // тригера ефектів — умова «ще не учасник» тут другий рубіж.
  it("member-claim: an active member cannot take an invited row", async () => {
    expect(
      await command(
        "memberEditor",
        ["update", "org_member", "invite@A"],
        "UPDATE public.org_member SET user_id = {memberEditor} WHERE id = {invite@A}"
      )
    ).toMatchObject({ code: "23505" })
  })
  // Самоприйняття рядка з призначеннями дає актору права без ключа
  // `assignment`; їх судить ключ `actor`
  // (`docs/architecture/rights-administration.md`
  // «Не більше, ніж маєш сам»). Політики не-учаснику скоупу `update` на
  // членстві не відкривають (права скоупу — лише в учасника, а в учасника
  // самоприйняття спиняє UNIQUE), тож кейс іде від власника таблиць.
  it.each([
    ["member-claim-assigned", "invite@A", "escalation"],
    ["member-claim-unassigned", "bareInvite@A", undefined],
  ] as const)("%s judges the actor's own increment", async (_, row, detail) => {
    const result = await inCommand(
      "outsider",
      ["update", "org_member", row],
      async (client) => {
        const { rowCount } = await client.query(
          sql(
            `UPDATE public.org_member SET user_id = {outsider} WHERE id = {${row}}`
          )
        )
        expect(rowCount).toBe(1)
        await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      },
      true
    )
    if (detail === undefined) success(result)
    else refusal(result, detail)
  })
  // rights_mine() на COMMIT рахує права за поточними claims: інший актор
  // дав би чужий приріст, тож відмова, як у знімку.
  it("the actor check refuses claims changed before COMMIT", async () => {
    const id = randomUUID()
    refusal(
      await inCommand(
        "root",
        admin("org_role_assignments", id),
        async (client) => {
          await client.query(sql(assignSql(id, TASK_VIEWER_ID)))
          await setLocalSetting(
            client,
            SESSION_CLAIMS_SETTING,
            JSON.stringify(claims("target"))
          )
          await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        }
      ),
      "rights-context"
    )
  })
  // Членство без призначень прав не несе — запобіжник його видалення не спиняє.
  it("deleting an unassigned member is allowed", async () => {
    changed(
      await command(
        "root",
        ["delete", "org_member", "other@A"],
        "DELETE FROM public.org_member WHERE id = {other@A} RETURNING id"
      )
    )
  })
  it.each([false, true])(
    "member-id-swap and users-id-swap refuse even in maintenance=%s",
    async (maintenance) => {
      const memberSwap =
        "UPDATE public.org_member SET id = CASE id WHEN {root@A} THEN {target@A}::uuid ELSE {root@A}::uuid END WHERE id IN ({root@A}, {target@A})"
      const usersSwap =
        "UPDATE public.users SET id = CASE id WHEN {root} THEN {target}::uuid ELSE {root}::uuid END WHERE id IN ({root}, {target})"
      // Незмінність ключа — тригер ключа таблиці виду
      // (`docs/architecture/rights-administration.md`
      // «Ролі, дельти й рядки членства»), той самий для членства,
      // «Користувачів» і будь-якого довідника чи документа.
      expect(await owner(memberSwap, maintenance)).toEqual(KEY_REFUSAL)
      expect(await owner(usersSwap, maintenance)).toEqual(KEY_REFUSAL)
    }
  )

  describe("the key of a kind table is immutable for any author", () => {
    // Рядки кейсів — без залежних: FK `NO ACTION` на змінений ключ відмовив
    // би `23503` раніше за тригер `AFTER` і сховав би, хто відмовляє. Задача
    // `K3` має рядки ТЧ, але її ключ не змінюється — лише ключі рядків ТЧ.
    const K1 = randomUUID()
    const K2 = randomUUID()
    const K3 = randomUUID()
    const L1 = randomUUID()
    const L2 = randomUUID()
    const rows = [
      `INSERT INTO public.task (id, org_id, project_id, date) VALUES ('${K1}', {A}, {P1}, now()), ('${K2}', {A}, {P1}, now()), ('${K3}', {A}, {P1}, now())`,
      `INSERT INTO public.${CHECKLIST_TABLE} (id, org_id, parent_id, line_number) VALUES ('${L1}', {A}, '${K3}', 1), ('${L2}', {A}, '${K3}', 2)`,
    ]
    const swap = (table: string, a: string, b: string) =>
      `UPDATE public.${table} SET id = CASE id WHEN '${a}'::uuid THEN '${b}'::uuid ELSE '${a}'::uuid END WHERE id IN ('${a}', '${b}')`
    const rekey = (table: string, a: string) =>
      `UPDATE public.${table} SET id = '${randomUUID()}' WHERE id = '${a}'`
    const cases: [string, string][] = [
      ["task-rekey", rekey("task", K1)],
      // Обмін одним `UPDATE`: PK не відкладений, тож без `BEFORE`-тригера
      // перший рядок дав би `23505`, а не названу відмову.
      ["task-swap", swap("task", K1, K2)],
      ["section-rekey", rekey(CHECKLIST_TABLE, L1)],
      ["section-swap", swap(CHECKLIST_TABLE, L1, L2)],
    ]
    /** Рядки кейсів і оператор — одним запитом власника. */
    const withRows = (statement: string) => [...rows, statement].join(";\n")

    it.each(
      cases.flatMap(([name, statement]) =>
        [false, true].map((m) => [name, m, statement] as const)
      )
    )(
      "%s refuses the owner outside a command, maintenance=%s",
      async (_, maintenance, statement) => {
        expect(await owner(withRows(statement), maintenance)).toEqual(
          KEY_REFUSAL
        )
      }
    )

    it.each(cases)("%s refuses under a command too", async (_, statement) => {
      // Рядки кейсу — до контексту: вставка під контекстом іншого кореня —
      // відмова ефектів, а не предмет кейсу. Далі власник таблиць під
      // контекстом: RLS і поколонковий грант (ключа в гранті `UPDATE` немає)
      // не заступають тригера — відмовляє саме ключ.
      const client = tx.client()
      await client.query("SAVEPOINT key_command")
      try {
        await client.query(sql(rows.join(";\n")))
        await setLocalSetting(
          client,
          SESSION_CLAIMS_SETTING,
          JSON.stringify(claims("root"))
        )
        await context(client, ["update", "task", K3])
        await expect(client.query(sql(statement))).rejects.toMatchObject(
          KEY_REFUSAL
        )
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT key_command")
      }
    })

    it("a handler that rewrites NEW.id after the key trigger is refused", async () => {
      // Обробник `beforeWrite` сортується після `simetra_key` (`zz_…`), тож
      // `BEFORE`-тригер ключа бачить незмінений `id`; відмовляє `AFTER`.
      const handler = [
        "CREATE FUNCTION public.zz_rekey() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.id := gen_random_uuid(); RETURN NEW; END $$",
        "CREATE TRIGGER task_zz_rekey BEFORE UPDATE ON public.task FOR EACH ROW EXECUTE FUNCTION public.zz_rekey()",
        `UPDATE public.task SET date = now() WHERE id = '${K1}'`,
      ]
      expect(await owner(withRows(handler.join(";\n")))).toEqual(KEY_REFUSAL)
    })

    it("a row without a key change passes", async () => {
      changed(
        await owner(
          withRows(
            `UPDATE public.task SET date = now() WHERE id = '${K1}' RETURNING id`
          )
        )
      )
    })
  })
  it.each([false, true])(
    "member-reinsert refuses user substitution in maintenance=%s",
    async (maintenance) => {
      refusal(
        await owner(
          "WITH d AS (DELETE FROM public.org_member WHERE id = {root2@A} RETURNING id, org_id) INSERT INTO public.org_member (id, org_id, user_id) SELECT id, org_id, {outsider} FROM d",
          maintenance
        ),
        "rights-context"
      )
    }
  )
  it("TRUNCATE is guarded, including maintenance", async () => {
    refusal(
      await owner("TRUNCATE public.org_role_assignments"),
      "rights-context"
    )
    refusal(
      await owner("TRUNCATE public.org_role_assignments", true),
      "rights-context"
    )
    expect(await owner("TRUNCATE public.org_member")).toMatchObject({
      code: "0A000",
    })
    refusal(
      await owner("TRUNCATE public.org_member CASCADE", true),
      "rights-context"
    )
  })
  it("owner cannot repoint members or reactivate users without context", async () => {
    refusal(
      await owner(
        "UPDATE public.org_member SET user_id = {outsider} WHERE id = {target@A}"
      ),
      "rights-context"
    )
    refusal(
      await owner(
        "UPDATE public.org_member SET user_id = {outsider} WHERE id = {invite@A}"
      ),
      "rights-context"
    )
    await tx.client().query("SAVEPOINT owner_invalid")
    try {
      await tx
        .client()
        .query("UPDATE public.users SET invalid = true WHERE id = $1", [
          key("other"),
        ])
      refusal(
        await owner(
          "UPDATE public.users SET invalid = false WHERE id = {other}"
        ),
        "rights-context"
      )
      success(
        await owner(
          "UPDATE public.users SET invalid = false WHERE id = {other}",
          true
        )
      )
    } finally {
      await tx.client().query("ROLLBACK TO SAVEPOINT owner_invalid")
    }
    success(
      await owner("UPDATE public.users SET invalid = true WHERE id = {target}")
    )
    success(
      await owner(
        "UPDATE public.org_member SET user_id = {outsider} WHERE id = {target@A}",
        true
      )
    )
    success(
      await owner(
        "UPDATE public.org_member SET user_id = {outsider} WHERE id = {invite@A}",
        true
      )
    )
  })
  // `invalid` вимикає людину для прав, тож звичайна команда оновлення
  // «Користувачів» його не змінює.
  it("a Users update command cannot change invalid", async () => {
    refusal(
      await command(
        "gAdmin",
        ["update", "users", "target"],
        "UPDATE public.users SET invalid = true WHERE id = {target}"
      ),
      "effect"
    )
  })
  it("the role check is rearmed when an assignment changes later", async () => {
    const id = randomUUID()
    refusal(
      await inCommand(
        "root",
        admin("org_roles", "unusedCustom"),
        async (client) => {
          await client.query(
            sql(
              "UPDATE public.org_roles SET deletion_mark = true WHERE id = {unusedCustom}"
            )
          )
          await client.query("SET CONSTRAINTS ALL IMMEDIATE")
          await client.query("SET CONSTRAINTS ALL DEFERRED")
          await context(client, admin("org_role_assignments", id))
          await client.query(
            sql(
              `INSERT INTO public.org_role_assignments (id, org_id, subject, custom_role) VALUES ('${id}', {A}, {target@A}, {unusedCustom})`
            )
          )
          await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        }
      ),
      "role-in-use"
    )
  })

  it("the first of two assignment images is the comparison baseline", async () => {
    refusal(
      await inCommand(
        "admin",
        admin("org_role_assignments", "targetRole"),
        async (client) => {
          await client.query(
            sql(
              `UPDATE public.org_role_assignments SET archetype = '${TASK_EDITOR_ID}' WHERE id = {targetRole}`
            )
          )
          await client.query(
            sql(
              "UPDATE public.org_role_assignments SET deletion_mark = false WHERE id = {targetRole}"
            )
          )
          await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        }
      ),
      "escalation"
    )
  })

  it("journal records the actor, relation, transaction and row images", async () => {
    const result = await commandAs<{ id: string }>(
      tx.client(),
      claims("root"),
      {
        action: "administerRights",
        object: "org_roles",
        root: key("unusedCustom"),
      },
      sql(
        'UPDATE public.org_roles SET "order" = 11 WHERE id = {unusedCustom} RETURNING id'
      ),
      {
        after: sql(
          "SELECT actor, reason, action, object, relation, xid::text, before, after FROM simetra.rights_journal WHERE row_id = {unusedCustom} AND xid = txid_current() ORDER BY seq DESC LIMIT 1"
        ),
      }
    )
    success(result)
    if (!("after" in result)) throw new Error("journal probe missing")
    expect(result.rows).toHaveLength(1)
    expect(result.after).toEqual([
      expect.objectContaining({
        actor: key("root"),
        reason: "command",
        action: "administerRights",
        object: "org_roles",
        relation: "public.org_roles",
        before: expect.objectContaining({ id: key("unusedCustom") }),
        after: expect.objectContaining({ id: key("unusedCustom"), order: 11 }),
      }),
    ])
    expect((result.after?.[0] as { xid?: string })?.xid).toMatch(/^\d+$/)
    const delta = randomUUID()
    const deltaJournal = await commandAs(
      tx.client(),
      claims("root"),
      {
        action: "administerRights",
        object: "org_roles",
        root: key("unusedCustom"),
      },
      sql(
        `INSERT INTO public.org_roles_delta (id, org_id, parent_id, line_number, object, action, extent, effect) VALUES ('${delta}', {A}, {unusedCustom}, 1, 'task', 'update', 'any', 'deny')`
      ),
      {
        after: `SELECT relation, parent_id, before, after FROM simetra.rights_journal WHERE row_id = '${delta}' ORDER BY seq DESC LIMIT 1`,
      }
    )
    success(deltaJournal)
    if (!("after" in deltaJournal))
      throw new Error("delta journal probe missing")
    expect(deltaJournal.after).toEqual([
      expect.objectContaining({
        relation: "public.org_roles_delta",
        parent_id: key("unusedCustom"),
        before: null,
        after: expect.objectContaining({ id: delta }),
      }),
    ])
  })

  // Образи журналу `rights_journal_of` віддає адміністраторові: у них лише
  // колонки моделі, а решта — та сама, що в цілого рядка, з тим самим кодуванням.
  // Зміна ключа (тригер ключа вимкнено: іншого шляху до неї немає) лишає в
  // `FULL JOIN` рядок без пари — його бік мусить бути `NULL`, бо сторож судить
  // `doc IS NOT NULL`.
  it.each<[string, (role: string) => Record<string, unknown>]>([
    [
      "org_role_assignments",
      () => assignmentRow(key("target@A"), { archetype: TASK_VIEWER_ID }),
    ],
    ["org_roles", () => ({ archetype: TASK_VIEWER_ID })],
    [
      "org_roles_delta",
      (role) => orgDeltaRow(key("A"), role, 1, ["deny", "task", "read", "any"]),
    ],
  ])(
    "journal images of %s carry the model columns only; an absent side is NULL",
    async (table, valuesOf) => {
      const client = tx.client()
      const [role, id, moved] = [randomUUID(), randomUUID(), randomUUID()]
      const stored = async (at: string) => {
        const { rows } = await client.query<{ doc: object; mark: string }>(
          `SELECT to_jsonb(r.*) - '${OUTSIDE_COLUMN}' AS doc, r.${OUTSIDE_COLUMN} AS mark FROM public.${table} r WHERE id = $1`,
          [at]
        )
        expect(rows[0]!.mark).toBe(OUTSIDE_MARK)
        return rows[0]!.doc
      }
      await client.query("SAVEPOINT outside_column")
      try {
        await addOutsideColumn(client, table)
        await insertOrphan(client, "org_roles", {
          id: role,
          org_id: key("A"),
          archetype: TASK_VIEWER_ID,
        })
        await insert(client, table, {
          org_id: key("A"),
          ...valuesOf(role),
          id,
        })
        const inserted = await stored(id)
        const { rows: triggers } = await client.query<{ name: string }>(
          "SELECT tgname AS name FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname LIKE '%simetra\\_key%'",
          [`public.${table}`]
        )
        expect(triggers.length).toBeGreaterThan(0)
        await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        for (const { name } of triggers)
          await client.query(
            `ALTER TABLE public.${table} DISABLE TRIGGER "${name}"`
          )
        await inMaintenance(client, async () => {
          await client.query(
            `UPDATE public.${table} SET org_id = org_id WHERE id = $1`,
            [id]
          )
          const updated = await stored(id)
          await client.query(
            `UPDATE public.${table} SET id = $2 WHERE id = $1`,
            [id, moved]
          )
          const rekeyed = await stored(moved)
          await client.query(`DELETE FROM public.${table} WHERE id = $1`, [
            moved,
          ])
          const { rows } = await client.query(
            "SELECT operation, before, after FROM simetra.rights_journal WHERE row_id = ANY ($1::uuid[]) ORDER BY seq",
            [[id, moved]]
          )
          expect(rows).toHaveLength(5)
          expect(rows.slice(0, 2)).toEqual([
            { operation: "INSERT", before: null, after: inserted },
            { operation: "UPDATE", before: inserted, after: updated },
          ])
          // Порядок двох рядків `FULL JOIN` довільний.
          expect(rows.slice(2, 4)).toEqual(
            expect.arrayContaining([
              { operation: "UPDATE", before: updated, after: null },
              { operation: "UPDATE", before: null, after: rekeyed },
            ])
          )
          expect(rows[4]).toEqual({
            operation: "DELETE",
            before: rekeyed,
            after: null,
          })
        })
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT outside_column")
      }
    }
  )

  it("a journal check failure rolls the rights write back", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT journal_failure")
    try {
      await client.query(
        "ALTER TABLE simetra.rights_journal ADD CONSTRAINT journal_reject_test CHECK (false) NOT VALID"
      )
      const id = randomUUID()
      const result = await command(
        "root",
        admin("org_role_assignments", id),
        assignSql(id, TASK_VIEWER_ID)
      )
      expect(result).toMatchObject({ code: "23514" })
      const { rows } = await client.query<{ n: number }>(
        "SELECT (SELECT count(*) FROM public.org_role_assignments WHERE id = $1)::int + (SELECT count(*) FROM simetra.rights_journal WHERE row_id = $1)::int AS n",
        [id]
      )
      expect(rows[0]?.n).toBe(0)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT journal_failure")
    }
  })

  it("versions advance once per statement and the API exposes only a member's scopes", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT version_probe")
    try {
      const version = async (scope: string) => {
        const { rows } = await client.query<{ version: string }>(
          "SELECT version::text FROM simetra.rights_versions WHERE scope = $1",
          [scope]
        )
        return Number(rows[0]?.version ?? 0)
      }
      let previous = await version(key("A"))
      const untouched = await version(key("B"))
      await insert(client, "org_role_assignments", {
        org_id: key("A"),
        ...assignmentRow(key("target@A"), { archetype: TASK_VIEWER_ID }),
      })
      expect(await version(key("A"))).toBe(++previous)
      expect(await version(key("B"))).toBe(untouched)
      await insert(
        client,
        "org_roles_delta",
        orgDeltaRow(key("A"), key("unusedCustom"), 1, [
          "deny",
          "task",
          "update",
          "dimension",
          REGION_DIMENSION_ID,
        ])
      )
      expect(await version(key("A"))).toBe(++previous)
      await insert(client, "org_member", {
        id: randomUUID(),
        org_id: key("A"),
        user_id: null,
      })
      expect(await version(key("A"))).toBe(++previous)
      await insert(client, "member_region", {
        org_id: key("A"),
        member_id: key("root@A"),
        region_id: key("R1"),
      })
      expect(await version(key("A"))).toBe(++previous)
      const api = await queryAs<{ scope: string; version: string }>(
        client,
        "user",
        claims("root"),
        "SELECT scope, version::text FROM simetra.rights_versions()"
      )
      expect(api).toMatchObject({
        rows: expect.arrayContaining([
          { scope: key("A"), version: String(previous) },
        ]),
      })
      if (!("rows" in api)) throw new Error("rights_versions API refused")
      expect(api.rows.map((row) => row.scope).sort()).toEqual(
        [key("A"), ZERO].sort()
      )
      const beforeGlobal = await version(ZERO)
      await insert(
        client,
        "global_role_assignments",
        assignmentRow(key("other"), { archetype: GLOBAL_ADMIN_ID })
      )
      expect(await version(ZERO)).toBe(beforeGlobal + 1)
      const ownerView = await client.query<{ scope: string }>(
        "SELECT scope FROM simetra.rights_versions()"
      )
      expect(ownerView.rows.map((r) => r.scope)).toEqual([ZERO])
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT version_probe")
    }
  })

  describe("the maxHolders limit of a role", () => {
    const MAX = "max-holders"
    type Row = [archetype: string, subject: string, container?: string]
    const value = (name: string | undefined) =>
      name === undefined ? "NULL" : `{${name}}`
    const rowSql = (
      table: string,
      id: string,
      [archetype, subject, container]: Row
    ) =>
      table === "global_role_assignments"
        ? `INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ('${id}', {${subject}}, '${archetype}')`
        : `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype, container) VALUES ('${id}', {A}, {${subject}}, '${archetype}', ${value(container)})`
    /**
     * Призначення команди `administerRights` носія `fullAccess` (⊆ його не
     * спиняє): кожен рядок — своя команда однієї транзакції, як у T3.
     */
    const assignEach = (
      rows: Row[],
      { user = "root", table = "org_role_assignments" } = {}
    ) => {
      const keys = rows.map(() => randomUUID())
      return inCommand(user, admin(table, keys[0]!), async (client) => {
        for (const [i, row] of rows.entries()) {
          await context(client, admin(table, keys[i]!))
          await client.query(sql(rowSql(table, keys[i]!, row)))
        }
        await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      })
    }
    /** Оператори режиму обслуговування — одним запитом, із COMMIT-перевіркою. */
    const maintenance = (...statements: string[]) =>
      owner(statements.join("; "), true)
    const orgRow = (archetype: string, subject: string, extra = "") =>
      `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype${extra === "" ? "" : ", deletion_mark"}) VALUES ('${randomUUID()}', {A}, {${subject}}, '${archetype}'${extra === "" ? "" : `, ${extra}`})`
    /** Контроль кейсу: два носії `OrgCapped` у A — понад межу. */
    const overLimit = () =>
      maintenance(
        orgRow(ORG_CAPPED_ID, "target@A"),
        orgRow(ORG_CAPPED_ID, "viewer@A")
      )

    it("a command over the limit is refused on COMMIT, at the limit it passes", async () => {
      success(await assignEach([[ORG_CAPPED_ID, "target@A"]]))
      refusal(
        await assignEach([
          [ORG_CAPPED_ID, "target@A"],
          [ORG_CAPPED_ID, "other@A"],
        ]),
        MAX
      )
      // Межа — своя в кожної ролі рівня.
      success(
        await assignEach([
          [ORG_CAPPED_PAIR_ID, "target@A"],
          [ORG_CAPPED_PAIR_ID, "other@A"],
        ])
      )
      refusal(
        await assignEach([
          [ORG_CAPPED_PAIR_ID, "target@A"],
          [ORG_CAPPED_PAIR_ID, "other@A"],
          [ORG_CAPPED_PAIR_ID, "viewer@A"],
        ]),
        MAX
      )
      // Рахуються різні користувачі, а не рядки.
      success(
        await assignEach([
          [ORG_CAPPED_ID, "target@A"],
          [ORG_CAPPED_ID, "target@A"],
        ])
      )
      const global = { user: "gAdmin", table: "global_role_assignments" }
      success(await assignEach([[GLOBAL_CAPPED_ID, "target"]], global))
      refusal(
        await assignEach(
          [
            [GLOBAL_CAPPED_ID, "target"],
            [GLOBAL_CAPPED_ID, "other"],
          ],
          global
        ),
        MAX
      )
    })

    it("maintenance mode does not bypass the limit", async () => {
      refusal(await overLimit(), MAX)
    })

    it("level values are separate: another scope, another container", async () => {
      success(
        await maintenance(
          orgRow(ORG_CAPPED_ID, "target@A"),
          `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ('${randomUUID()}', {B}, {bAdmin@B}, '${ORG_CAPPED_ID}')`
        )
      )
      const project = (subject: string, container: string) =>
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype, container) VALUES ('${randomUUID()}', {A}, {${subject}}, '${PROJECT_CAPPED_ID}', {${container}})`
      success(
        await maintenance(project("target@A", "P1"), project("other@A", "P2"))
      )
      refusal(
        await maintenance(project("target@A", "P1"), project("other@A", "P1")),
        MAX
      )
      // Контейнер рядка ролі рівня скоупу чи глобального значення рівня не
      // ділить: рядок з ним — дієвий носій усього рівня.
      refusal(
        await assignEach([
          [ORG_CAPPED_ID, "target@A"],
          [ORG_CAPPED_ID, "other@A", "P1"],
        ]),
        MAX
      )
      refusal(
        await maintenance(
          `INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ('${randomUUID()}', {target}, '${GLOBAL_CAPPED_ID}')`,
          `INSERT INTO public.global_role_assignments (id, subject, archetype, container) VALUES ('${randomUUID()}', {other}, '${GLOBAL_CAPPED_ID}', {P1})`
        ),
        MAX
      )
      refusal(await overLimit(), MAX)
    })

    it("non-holders are not counted: a custom role, a marked row, an invalid user", async () => {
      const custom = randomUUID()
      success(
        await maintenance(
          `INSERT INTO public.org_roles (id, org_id, archetype) VALUES ('${custom}', {A}, '${ORG_CAPPED_ID}')`,
          `INSERT INTO public.org_role_assignments (id, org_id, subject, custom_role) VALUES ('${randomUUID()}', {A}, {other@A}, '${custom}')`,
          orgRow(ORG_CAPPED_ID, "target@A")
        )
      )
      success(
        await maintenance(
          orgRow(ORG_CAPPED_ID, "other@A", "true"),
          orgRow(ORG_CAPPED_ID, "target@A")
        )
      )
      success(
        await maintenance(
          "UPDATE public.users SET invalid = true WHERE id = {other}",
          orgRow(ORG_CAPPED_ID, "other@A"),
          orgRow(ORG_CAPPED_ID, "target@A")
        )
      )
      refusal(await overLimit(), MAX)
    })

    // Носій з'являється й без вставки: зміна рядка, що робить його дієвим
    // прямим рядком обмеженої ролі, ставить ключ так само
    // (`docs/architecture/rights-administration.md` «Носії»).
    it.each([
      [
        "unmarking",
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype, deletion_mark) VALUES ({row}, {A}, {other@A}, '${ORG_CAPPED_ID}', true)`,
        "SET deletion_mark = false",
      ],
      [
        "changing the archetype",
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ({row}, {A}, {other@A}, '${TASK_VIEWER_ID}')`,
        `SET archetype = '${ORG_CAPPED_ID}'`,
      ],
      [
        "changing the subject",
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ({row}, {A}, {target@A}, '${ORG_CAPPED_ID}')`,
        "SET subject = {other@A}",
      ],
      [
        "changing the container",
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype, container) VALUES ({row}, {A}, {other@A}, '${PROJECT_CAPPED_ID}', {P2})`,
        "SET container = {P1}",
      ],
      [
        "changing the scope",
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ({row}, {B}, {bAdmin@B}, '${ORG_CAPPED_ID}')`,
        "SET org_id = {A}, subject = {bAdmin@A}",
      ],
      [
        "dropping the custom role",
        `INSERT INTO public.org_roles (id, org_id, archetype) VALUES ({custom}, {A}, '${ORG_CAPPED_ID}'); INSERT INTO public.org_role_assignments (id, org_id, subject, custom_role) VALUES ({row}, {A}, {other@A}, {custom})`,
        `SET custom_role = NULL, archetype = '${ORG_CAPPED_ID}'`,
      ],
    ])(
      "an update that makes a holder over the limit is refused: %s",
      async (_, seed, change) => {
        const client = tx.client()
        const row = randomUUID()
        const local = (text: string) =>
          sql(
            text
              .replaceAll("{row}", `'${row}'`)
              .replaceAll("{custom}", `'${randomUUID()}'`)
          )
        await client.query("SAVEPOINT holder_update")
        try {
          await client.query("SET CONSTRAINTS ALL IMMEDIATE")
          // Межа вже досягнута: носій `OrgCapped` у A і носій `ProjectCapped`
          // на P1.
          await inMaintenance(client, () =>
            client.query(
              local(
                `${orgRow(ORG_CAPPED_ID, "target@A")}; INSERT INTO public.org_role_assignments (id, org_id, subject, archetype, container) VALUES ('${randomUUID()}', {A}, {target@A}, '${PROJECT_CAPPED_ID}', {P1}); ${seed}`
              )
            )
          )
          refusal(
            await owner(
              local(
                `UPDATE public.org_role_assignments ${change} WHERE id = {row}`
              ),
              true
            ),
            MAX
          )
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT holder_update")
        }
      }
    )

    // Прийняття запрошення пише лише користувача рядка членства, рядків
    // призначень не пише: ключ ставить тригер членства.
    it("an invited holder is not counted until a user fills the member row", async () => {
      const client = tx.client()
      await client.query("SAVEPOINT invited_holder")
      try {
        await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        await inMaintenance(client, () =>
          client.query(
            sql(
              `${orgRow(ORG_CAPPED_ID, "invite@A")}; ${orgRow(ORG_CAPPED_ID, "target@A")}`
            )
          )
        )
        refusal(
          await owner(
            "UPDATE public.org_member SET user_id = {outsider} WHERE id = {invite@A}",
            true
          ),
          MAX
        )
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT invited_holder")
      }
    })

    // Користувач рядка членства A → B: носій, якого не рахували (A
    // недійсний), стає дієвим — ключ ставить тригер членства.
    it("a member row whose user changes to a valid one is judged against the limit", async () => {
      const client = tx.client()
      await client.query("SAVEPOINT member_change")
      try {
        await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        await inMaintenance(client, () =>
          client.query(
            sql(
              `UPDATE public.users SET invalid = true WHERE id = {other}; ${orgRow(ORG_CAPPED_ID, "other@A")}; ${orgRow(ORG_CAPPED_ID, "target@A")}`
            )
          )
        )
        refusal(
          await owner(
            "UPDATE public.org_member SET user_id = {outsider} WHERE id = {other@A}",
            true
          ),
          MAX
        )
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT member_change")
      }
    })

    // Значення рівня понад межу (відоме обмеження: `invalid` `true → false` у
    // режимі обслуговування межі не судить) лишається виправним: зняття,
    // позначка й зміна, що не додає носія, ключа не ставлять.
    it("removing a holder or keeping one over the limit passes", async () => {
      const client = tx.client()
      const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()]
      const holder = (id: string, subject: string) =>
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ('${id}', {A}, {${subject}}, '${ORG_CAPPED_ID}')`
      await client.query("SAVEPOINT over_limit")
      try {
        await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        await inMaintenance(client, async () => {
          await client.query(
            sql(
              "UPDATE public.users SET invalid = true WHERE id IN ({other}, {viewer})"
            )
          )
          await client.query(
            sql(
              [
                holder(first, "target@A"),
                holder(second, "other@A"),
                holder(third, "viewer@A"),
              ].join("; ")
            )
          )
          await client.query(
            sql(
              "UPDATE public.users SET invalid = false WHERE id IN ({other}, {viewer})"
            )
          )
        })
        const { rows } = await client.query<{ n: number }>(
          sql(
            `SELECT count(DISTINCT m.user_id)::int AS n FROM public.org_role_assignments a JOIN public.org_member m ON m.id = a.subject JOIN public.users u ON u.id = m.user_id AND NOT u.invalid WHERE a.org_id = {A} AND a.archetype = '${ORG_CAPPED_ID}' AND NOT a.deletion_mark`
          )
        )
        expect(rows).toEqual([{ n: 3 }])
        success(
          await owner(
            `UPDATE public.org_role_assignments SET deletion_mark = true WHERE id = '${third}'`,
            true
          )
        )
        success(
          await owner(
            `DELETE FROM public.org_role_assignments WHERE id = '${third}'`,
            true
          )
        )
        success(
          await owner(
            `UPDATE public.org_role_assignments SET archetype = archetype WHERE id = '${first}'`,
            true
          )
        )
        refusal(await owner(holder(randomUUID(), "editor@A"), true), MAX)
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT over_limit")
      }
    })

    // Ключ — пара (роль, скоуп): роль понад межу (межу знижено в метаданих
    // чи відоме обмеження) блокує лише нових носіїв себе, а не прийняття
    // члена без неї й не призначення іншої обмеженої ролі
    // (`docs/architecture/rights-administration.md` «Носії»).
    it("a role over its limit blocks only new holders of that role", async () => {
      const client = tx.client()
      const holder = (archetype: string, subject: string) =>
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ('${randomUUID()}', {A}, {${subject}}, '${archetype}')`
      await client.query("SAVEPOINT role_over_limit")
      try {
        await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        // `OrgCapped` (межа 1) у A — три дієві носії; запрошений `invite@A`
        // теж його має, `bareInvite@A` обмежених ролей не має.
        await inMaintenance(client, async () => {
          await client.query(
            sql("UPDATE public.users SET invalid = true WHERE id = {other}")
          )
          await client.query(
            sql(
              [
                holder(ORG_CAPPED_ID, "target@A"),
                holder(ORG_CAPPED_ID, "other@A"),
                holder(ORG_CAPPED_ID, "invite@A"),
              ].join("; ")
            )
          )
          await client.query(
            sql("UPDATE public.users SET invalid = false WHERE id = {other}")
          )
        })
        success(
          await owner(
            "UPDATE public.org_member SET user_id = {outsider} WHERE id = {bareInvite@A}",
            true
          )
        )
        success(await owner(holder(ORG_CAPPED_PAIR_ID, "editor@A"), true))
        // Контроль: новий носій ролі понад межу — відмова, і через
        // призначення, і через прийняття запрошення.
        refusal(await owner(holder(ORG_CAPPED_ID, "editor@A"), true), MAX)
        refusal(
          await owner(
            "UPDATE public.org_member SET user_id = {outsider} WHERE id = {invite@A}",
            true
          ),
          MAX
        )
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT role_over_limit")
      }
    })

    // Значення рівня контейнерної ролі — пара (скоуп, контейнер): контейнер
    // понад межу блокує лише нових носіїв у собі, не в іншому контейнері.
    it("a container role over its limit in one container blocks only that container", async () => {
      const client = tx.client()
      const project = (subject: string, container: string) =>
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype, container) VALUES ('${randomUUID()}', {A}, {${subject}}, '${PROJECT_CAPPED_ID}', {${container}})`
      await client.query("SAVEPOINT container_over_limit")
      try {
        await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        // `ProjectCapped` (межа 1) на P1 — два дієві носії.
        await inMaintenance(client, async () => {
          await client.query(
            sql("UPDATE public.users SET invalid = true WHERE id = {other}")
          )
          await client.query(
            sql(
              [project("target@A", "P1"), project("other@A", "P1")].join("; ")
            )
          )
          await client.query(
            sql("UPDATE public.users SET invalid = false WHERE id = {other}")
          )
        })
        success(await owner(project("editor@A", "P2"), true))
        refusal(await owner(project("editor@A", "P1"), true), MAX)
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT container_over_limit")
      }
    })

    // Одна роль у двох скоупах однієї транзакції — два ключі: голий id ролі
    // злив би їх у черзі, і другий скоуп лишився б без перевірки.
    it("the same capped role in two scopes of one transaction is judged per scope", async () => {
      refusal(
        await maintenance(
          `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ('${randomUUID()}', {B}, {bAdmin@B}, '${ORG_CAPPED_ID}')`,
          orgRow(ORG_CAPPED_ID, "target@A"),
          orgRow(ORG_CAPPED_ID, "other@A")
        ),
        MAX
      )
    })
  })

  it("the pending keys are cleaned after two commands, the actor snapshot is kept", async () => {
    const [first, second] = [randomUUID(), randomUUID()]
    success(
      await inCommand(
        "root",
        admin("org_role_assignments", first),
        async (client) => {
          await client.query(sql(assignSql(first, TASK_VIEWER_ID)))
          await context(client, admin("org_role_assignments", second))
          await client.query(sql(assignSql(second, TASK_VIEWER_ID, "other@A")))
          // Оператор обслуговування — поза командою: з контекстом його судив
          // би тригер ефектів як некореневий запис команди
          await restoreOwnerRole(client)
          await setLocalSetting(client, COMMAND_SETTING, "")
          await inMaintenance(client, () =>
            client.query(
              sql(
                'UPDATE public.org_roles SET "order" = 9 WHERE id = {unusedCustom}'
              )
            )
          )
          await client.query("SET CONSTRAINTS ALL IMMEDIATE")
          const { rows } = await client.query<{ n: number }>(PENDING_ROWS)
          expect(rows[0]?.n).toBe(0)
          const headers = await client.query<{ n: number }>(RIGHTS_HEADERS)
          expect(headers.rows[0]?.n).toBe(1)
        }
      )
    )
  })

  it("IMMEDIATE mode does not lose the actor snapshot", async () => {
    const id = randomUUID()
    success(
      await inCommand(
        "admin",
        admin("org_role_assignments", id),
        async (client) => {
          await client.query("SET CONSTRAINTS ALL IMMEDIATE")
          await client.query(sql(assignSql(id, TASK_VIEWER_ID)))
          await restoreOwnerRole(client)
          const { rows } = await client.query<{ n: number }>(PENDING_ROWS)
          expect(rows[0]?.n).toBe(0)
          const headers = await client.query<{ n: number }>(RIGHTS_HEADERS)
          expect(headers.rows[0]?.n).toBe(1)
        }
      )
    )
  })

  it("membership-only transactions release their queue and keep the actor snapshot", async () => {
    success(
      await inCommand(
        "memberEditor",
        ["update", "org_member", "other@A"],
        async (client) => {
          // Рядок справді змінено: інакше тригери оператора без рядків нічого б не довели
          const { rowCount } = await client.query(
            sql(
              "UPDATE public.org_member SET user_id = user_id WHERE id = {other@A}"
            )
          )
          expect(rowCount).toBe(1)
          await client.query("SET CONSTRAINTS ALL IMMEDIATE")
          await restoreOwnerRole(client)
          const { rows } = await client.query<{ n: number }>(PENDING_ROWS)
          expect(rows[0]?.n).toBe(0)
          const headers = await client.query<{ n: number }>(RIGHTS_HEADERS)
          expect(headers.rows[0]?.n).toBe(1)
        }
      )
    )
  })
})

describe("maintenance only from the owner login", () => {
  it("an owner-owned definer enables maintenance only for the owner login", async () => {
    const model = await ownerLoginModel()
    expect(model.diagnostics).toEqual([])
    await withRollback(async (client) => {
      await deploy(client, model.model!)
      const member = await seedProbes(client)
      // Логін поза переліками провайдера: заборонний список його пропускав.
      // Роль входу й членство власник не створить — це дає суперкористувач
      // стека в точці збереження транзакції тесту
      const foreign = testRoleName("foreign_login")
      await asStackSuperuser(client, async () => {
        await client.query(`CREATE ROLE ${foreign} LOGIN`)
        await client.query(
          `GRANT ${quoteIdent(testRoleFor("user")!)} TO ${foreign}`
        )
      })
      const owner = PROVIDER_OWNER_ROLES
      await probe(client, member, owner)
      await probe(client, member, foreign, "rights-context")
      for (const login of PROVIDER_LOGIN_ROLES)
        await probe(client, member, login, "rights-context")
      await probe(client, member, owner, "rights-context", "debt_grant_plain")
    })
  }, 120_000)

  // План, помилково застосований під входом сервісу провайдера: функціями прав
  // володіє сам вхід, тож `session_user = current_user` істинне, і режим
  // закриває лише перелік входів. Контроль — тегований вхід з тими самими
  // правами поза переліком: йому режим відкрито, отже відмову дає саме перелік
  const strayLogin = testRoleName("stray_login")
  it.each([
    ["enables", "a login outside the provider list", strayLogin, undefined],
    ["never enables", "a provider login", authLoginRole(), "rights-context"],
  ] as const)(
    "%s maintenance for %s that owns the rights functions",
    async (_verdict, _login, login, refused) => {
      const model = await ownerLoginModel()
      expect(model.diagnostics).toEqual([])
      await withRollback(async (client) => {
        // Права на застосування дає суперкористувач стека; відкат знімає їх
        await asStackSuperuser(client, async () => {
          if (login === strayLogin)
            await client.query(`CREATE ROLE ${quoteIdent(login)} LOGIN`)
          const { rows } = await client.query<{ name: string }>(
            "SELECT current_database() AS name"
          )
          await client.query(
            `GRANT CREATE ON DATABASE ${quoteIdent(rows[0]!.name)} TO ${quoteIdent(login)}`
          )
          await client.query(
            `GRANT USAGE, CREATE ON SCHEMA public TO ${quoteIdent(login)}`
          )
          const identity = identityGrantSql(
            login,
            PROVIDER_IDENTITY_SOURCES.table
          )
          await client.query(identity.usage)
          await client.query(identity.table)
        })
        const member = await asSessionLogin(client, login, async () => {
          await deploy(client, model.model!)
          return seedProbes(client)
        })
        const { rows } = await client.query<{ owner: string }>(
          `SELECT DISTINCT pg_get_userbyid(proowner)::text AS owner
             FROM pg_catalog.pg_proc
            WHERE prosecdef AND strpos(prosrc, $1) > 0`,
          [RIGHTS_MAINTENANCE_SETTING]
        )
        expect(rows).toEqual([{ owner: login }])
        await probe(client, member, login, refused)
      })
    },
    120_000
  )

  // За правильного застосування власник функцій, що вмикають режим, — роль
  // власника профілю, а не вхід провайдера і не суперкористувач
  it("the functions that read the maintenance setting belong to the owner role of the profile", async () => {
    const model = await ownerLoginModel()
    expect(model.diagnostics).toEqual([])
    await withRollback(async (client) => {
      await deploy(client, model.model!)
      const { rows } = await client.query<{
        fn: string
        owner: string
        superuser: boolean
      }>(
        `SELECT n.nspname || '.' || p.proname AS fn, r.rolname AS owner, r.rolsuper AS superuser
           FROM pg_catalog.pg_proc p
           JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
           JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
          WHERE p.prosecdef AND strpos(p.prosrc, $1) > 0
          ORDER BY 1`,
        [RIGHTS_MAINTENANCE_SETTING]
      )
      // Функції режиму справді є: інакше «усі власника» нічого б не довело
      expect(rows.length).toBeGreaterThan(0)
      const owner = PROVIDER_OWNER_ROLES
      expect(PROVIDER_LOGIN_ROLES).not.toContain(owner)
      expect(
        rows.filter((row) => row.owner !== owner || row.superuser)
      ).toEqual([])
    })
  }, 120_000)
})

// Межа `maxHolders` (`docs/architecture/rights-administration.md` «Носії»):
// творець кореня сам межі не перевищує (скоуп порожній, межа ≥ 1), а друге
// пряме призначення тієї самої ролі в транзакції створення — так.
describe("the maxHolders limit of a root creator role", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(tenantSelfService(), profileLayer(), {
        [ROLE_FILE("TenantOwner")]: { maxHolders: 1 },
      })
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    for (const user of ["creator", "other"]) ids[user] = await signUp(client)
  }, 120_000)
  afterAll(() => tx.close())

  /** Ядро кореня `organization` з новим учасником-творцем `member`. */
  const create = (root: string, member: string) => ({
    context: { action: "create", object: "organization", root },
    sql: "SELECT public.organization_create_root($1::jsonb, $2::jsonb, $3::uuid)::jsonb AS r",
    params: [JSON.stringify({ id: root }), JSON.stringify({}), member],
  })

  it("the creator alone passes, a second direct holder in the same transaction is refused", async () => {
    const run = (steps: Parameters<typeof commandSteps>[2]) =>
      commandSteps(tx.client(), claimsFor("user", ids.creator!), steps, {
        immediate: true,
      })
    expect(
      (await run([create(randomUUID(), randomUUID())])).refusal
    ).toBeUndefined()
    const root = randomUUID()
    const member = randomUUID()
    const assignment = randomUUID()
    const outcome = await run([
      create(root, randomUUID()),
      // Учасника з чужим користувачем команда не заведе (`effect`): рядок
      // запрошеного, а користувача дає режим обслуговування — дублер
      // прийняття, що пише лише користувача.
      {
        context: { action: "create", object: "org_member", root: member },
        sql: "INSERT INTO public.org_member (id, org_id) VALUES ($1, $2)",
        params: [member, root],
      },
      {
        context: {
          action: "administerRights",
          object: "org_role_assignments",
          root: assignment,
        },
        sql: "INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)",
        params: [assignment, root, member, TENANT_OWNER_ID],
      },
      {
        // Оператор обслуговування — поза командою: з контекстом його судив
        // би тригер ефектів як запис команди.
        check: async (client) => {
          await setLocalSetting(client, COMMAND_SETTING, "")
          return inMaintenance(client, () =>
            client.query(
              "UPDATE public.org_member SET user_id = $2 WHERE id = $1",
              [member, ids.other]
            )
          )
        },
      },
    ])
    expect(outcome.refusal).toEqual({
      code: "42501",
      message: "command.forbidden",
      detail: "max-holders",
    })
    expect(outcome.completed).toHaveLength(4)
  })
})

// Інваріант паралельних транзакцій межі `maxHolders`
// (`docs/architecture/rights-administration.md` «Носії»): замок — рядок версії
// прав скоупу, який тригер призначень і тригер членства беруть першим кроком.
// Без нього друга транзакція не чекала б першої, а без утвердження очікування
// послідовні COMMIT замка не доводять: відкладена перевірка другої бачить
// закомічений рядок першої й без нього. Дві сесії потребують закоміченої моделі
// — тегована база.
describe("the maxHolders limit under two sessions", () => {
  const db = taggedModelDatabase("max_holders")
  const ids: Seed = {}
  let first: pg.Client
  let second: pg.Client
  let observer: pg.Client

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(writeRoles(), adminRoles(), cappedRoles(), profileLayer())
    )
    expect(result.diagnostics).toEqual([])
    await db.create()
    const client = await db.connect()
    try {
      await client.query("BEGIN")
      await deploy(client, result.model!)
      const row = async (key: string, table: string, values = {}) => {
        ids[key] = randomUUID()
        await insert(client, table, { id: ids[key], ...values })
      }
      for (const org of ["A", "B"]) await row(org, "organization")
      for (const user of ["root", "one", "two", "three"])
        ids[user] = await signUp(client)
      for (const [member, org, user] of [
        ["root@A", "A", "root"],
        ["one@A", "A", "one"],
        ["two@A", "A", "two"],
        ["root@B", "B", "root"],
        ["one@B", "B", "one"],
        ["invite@B", "B", null],
      ] as const)
        await row(member, "org_member", {
          org_id: ids[org],
          user_id: user === null ? null : ids[user],
        })
      for (const [org, member, archetype] of [
        ["A", "root@A", ORG_ADMIN_ID],
        ["B", "root@B", ORG_ADMIN_ID],
        // Запрошений носій ще не рахується: користувача дасть сесія.
        ["B", "invite@B", ORG_CAPPED_ID],
      ] as const)
        await insert(client, "org_role_assignments", {
          org_id: ids[org],
          ...assignmentRow(ids[member]!, { archetype }),
        })
      await client.query("COMMIT")
    } finally {
      await client.end()
    }
    first = await db.connect()
    second = await db.connect()
    observer = await superuserClient(db.database)
  }, 120_000)

  afterAll(async () => {
    for (const c of [first, second]) {
      await c?.query("ROLLBACK").catch(() => undefined)
      await c?.end()
    }
    await observer?.end()
    await db.drop()
  }, 60_000)

  /** Призначення `OrgCapped` командою `root` у транзакції, яку тримає викликач. */
  const assign = async (client: pg.Client, org: string, member: string) => {
    const id = randomUUID()
    await client.query("BEGIN")
    await setLocalSetting(
      client,
      SESSION_CLAIMS_SETTING,
      JSON.stringify(claimsFor("user", ids.root!))
    )
    await setLocalSetting(
      client,
      COMMAND_SETTING,
      JSON.stringify({
        action: "administerRights",
        object: "org_role_assignments",
        root: id,
      })
    )
    await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
    await client.query(
      "INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)",
      [id, ids[org], ids[member], ORG_CAPPED_ID]
    )
  }
  /** Користувач запрошеного рядка — дублер прийняття: пише лише користувача. */
  const accept = async (client: pg.Client, member: string, user: string) => {
    await client.query("BEGIN")
    await inMaintenance(client, () =>
      client.query("UPDATE public.org_member SET user_id = $2 WHERE id = $1", [
        ids[member],
        ids[user],
      ])
    )
  }
  const pidOf = async (c: pg.Client) =>
    (await c.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!
      .pid
  /**
   * T1 тримає нового носія до межі; запис T2 стартує без `await` і мусить
   * стати на замок T1; T1 комітиться; COMMIT T2 — відмова чи успіх.
   */
  const race = async (
    hold: (c: pg.Client) => Promise<void>,
    write: (c: pg.Client) => Promise<void>
  ): Promise<Result> => {
    const pid = await pidOf(second)
    await hold(first)
    const pending = write(second)
    try {
      await waitForLock(observer, pid)
      await first.query("COMMIT")
      await pending
      await second.query("COMMIT")
      return { rows: [] }
    } catch (error) {
      if (!(error instanceof pg.DatabaseError)) throw error
      return {
        code: error.code ?? "",
        message: error.message,
        detail: error.detail,
      }
    } finally {
      // Шлях збою: друга сесія не висить на замку першої після тесту
      await first.query("ROLLBACK").catch(() => undefined)
      await pending.catch(() => undefined)
      await second.query("ROLLBACK").catch(() => undefined)
    }
  }
  const RACE_TIMEOUT = 30_000

  it(
    "a command waits for a command holding the last free seat and is refused",
    async () => {
      refusal(
        await race(
          (c) => assign(c, "A", "one@A"),
          (c) => assign(c, "A", "two@A")
        ),
        "max-holders"
      )
    },
    RACE_TIMEOUT
  )

  it(
    "a command waits for an acceptance holding the last free seat and is refused",
    async () => {
      refusal(
        await race(
          (c) => accept(c, "invite@B", "three"),
          (c) => assign(c, "B", "one@B")
        ),
        "max-holders"
      )
    },
    RACE_TIMEOUT
  )
})
