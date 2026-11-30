import { createHash, randomBytes, randomUUID } from "node:crypto"
import pg from "pg"
import { describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  COMMAND_SETTING,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
  type CommandContext,
} from "simetra/model"
import {
  GLOBAL_ADMIN_ID,
  INVITATIONS,
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  PROJECT_READER_ID,
  TASK_VIEWER_ID,
  adminRoles,
  policyDomain,
  profileLayer,
  setLocalSetting,
  signUp,
  superuserClient,
  waitForLock,
} from "../../../simetra/test/support"
import { seedUnderMaintenance, sessionOf, withModelTarget } from "./support/db"

/**
 * Прийняття запрошення з справжнім COMMIT і двома сесіями (спека запрошень
 * §5, §9): нова транзакція після прийняття, повторне прийняття тим самим
 * секретом і паралельні зміни (І11). Замки рядків і `READ COMMITTED` між
 * з'єднаннями вирішує Postgres, а точка збереження однієї транзакції
 * відкотила б і замок — тому ціль із моделлю (`withModelTarget`), засів
 * закомічений, кожен крок — власна транзакція сесії, як у T3. Відмови
 * кроків 1–6 в одній транзакції — `simetra/test/db/invitations-accept`.
 */

const MEMBER = "org_member"
const ASSIGNMENTS = "org_role_assignments"

/** Справжній секрет T3: 32 байти base64url; у базу йде лише `sha256`. */
const secret = () =>
  createHash("sha256").update(randomBytes(32).toString("base64url")).digest()

async function session(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  return client
}

/**
 * Початок транзакції команди: claims → контекст → роль команд, як
 * `runCommand`. Завершує транзакцію той, хто кличе: замок має пережити крок.
 */
async function begin(
  client: pg.Client,
  claims: Record<string, unknown>,
  context?: CommandContext
): Promise<void> {
  await client.query("BEGIN")
  await setLocalSetting(client, SESSION_CLAIMS_SETTING, JSON.stringify(claims))
  if (context !== undefined)
    await setLocalSetting(client, COMMAND_SETTING, JSON.stringify(context))
  await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
}

/** Помилка Postgres кроку чи `undefined`: відмова — очікуваний результат. */
async function failureOf(step: Promise<unknown>): Promise<unknown> {
  try {
    await step
    return undefined
  } catch (error) {
    if (!(error instanceof pg.DatabaseError)) throw error
    return error
  }
}

const pidOf = async (client: pg.Client) =>
  (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
    .rows[0]!.pid

/**
 * Спостерігач замків — суперкористувач стека: подію очікування чужого
 * бекенда `pg_stat_activity` показує лише ролям з правами його входу.
 */
async function waitingOn(pid: number): Promise<void> {
  const observer = await superuserClient()
  try {
    await waitForLock(observer, pid)
  } finally {
    await observer.end()
  }
}

const ESCALATION = {
  code: "42501",
  message: "command.forbidden",
  detail: "escalation",
}

async function compiled(): Promise<CompiledModel> {
  const { model, diagnostics } = await compile(
    policyDomain(INVITATIONS, adminRoles(), profileLayer())
  )
  expect(diagnostics).toEqual([])
  return model!
}

describe("invitation acceptance: commit and concurrency", () => {
  it("accepts in its own transaction, once, and serializes parallel changes", async () => {
    const model = await compiled()
    await withModelTarget(model, async (url) => {
      const owner = await session(url)
      const one = await session(url)
      const two = await session(url)
      const ids: Record<string, string> = {}
      const key = (name: string) => {
        const id = ids[name]
        if (id === undefined) throw new Error(`unknown seed key ${name}`)
        return id
      }
      const as = (user: string) => sessionOf(key(user))
      try {
        const pending = [
          ["viewer", { archetype: TASK_VIEWER_ID }],
          ["custom", { custom_role: "custom-role" }],
          ["container", { archetype: PROJECT_READER_ID, container: "project" }],
          ["owner", { archetype: ORG_ADMIN_ID }],
          ["changed", { archetype: TASK_VIEWER_ID }],
          ["waits", { archetype: TASK_VIEWER_ID }],
          ["added", { archetype: TASK_VIEWER_ID }],
          ["delta", { custom_role: "delta-role" }],
          ["global", { archetype: TASK_VIEWER_ID }],
        ] as const
        await seedUnderMaintenance(owner, async () => {
          for (const user of ["root", ...pending.map(([name]) => name)])
            ids[user] = await signUp(owner)
          ids.A = randomUUID()
          ids.project = randomUUID()
          await owner.query(
            "INSERT INTO public.organization (id) VALUES ($1)",
            [ids.A]
          )
          await owner.query(
            "INSERT INTO public.project (id, org_id) VALUES ($1, $2)",
            [ids.project, ids.A]
          )
          for (const role of ["custom-role", "delta-role"]) {
            ids[role] = randomUUID()
            await owner.query(
              "INSERT INTO public.org_roles (id, org_id, archetype) VALUES ($1, $2, $3)",
              [ids[role], ids.A, TASK_VIEWER_ID]
            )
          }
          await owner.query(
            "INSERT INTO public.org_roles_delta (id, org_id, parent_id, line_number, object, action, extent, effect) VALUES ($1, $2, $3, 1, 'task', 'read', 'own', 'deny')",
            [randomUUID(), ids.A, key("custom-role")]
          )
          const assign = async (
            member: string,
            row: {
              archetype?: string
              custom_role?: string
              container?: string
            }
          ) => {
            ids[`assignment:${member}`] = randomUUID()
            await owner.query(
              `INSERT INTO public.${ASSIGNMENTS} (id, org_id, subject, archetype, custom_role, container) VALUES ($1, $2, $3, $4, $5, $6)`,
              [
                ids[`assignment:${member}`],
                ids.A,
                key(member),
                row.archetype ?? null,
                row.custom_role === undefined ? null : key(row.custom_role),
                row.container === undefined ? null : key(row.container),
              ]
            )
          }
          const member = async (name: string, user: string | null) => {
            ids[name] = randomUUID()
            await owner.query(
              `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
              [ids[name], ids.A, user]
            )
          }
          await member("root@A", key("root"))
          await assign("root@A", { archetype: ORG_ADMIN_ID })
          for (const [name, row] of pending) {
            await member(`${name}@A`, null)
            await assign(`${name}@A`, row)
          }
        })

        /** Видача власником скоупу — своя закомічена транзакція. */
        const issue = async (member: string) => {
          const hash = secret()
          await begin(one, as("root"), {
            action: "update",
            object: MEMBER,
            root: key(member),
          })
          await one.query(`SELECT public.${MEMBER}_invitation_issue($1, $2)`, [
            key(member),
            hash,
          ])
          await one.query("COMMIT")
          return hash
        }
        const accept = async (
          client: pg.Client,
          user: string,
          hash: Buffer
        ) => {
          await begin(client, as(user))
          return (
            await client.query<{ r: unknown }>(
              "SELECT simetra.invitation_accept($1) AS r",
              [hash]
            )
          ).rows[0]!.r
        }
        const accepted = (member: string) => ({
          outcome: "accepted",
          scopeKind: ORG_KIND_ID,
          scope: key("A"),
          member: key(member),
        })
        /** Наступна команда прийнятого: створення проєкту в скоупі. */
        const createProject = async (user: string) => {
          const id = randomUUID()
          await begin(one, as(user), {
            action: "create",
            object: "project",
            root: id,
          })
          const failure = await failureOf(
            one.query("SELECT public.project_save($1::jsonb, NULL, NULL)", [
              JSON.stringify({ id, org_id: key("A") }),
            ])
          )
          await one.query(failure === undefined ? "COMMIT" : "ROLLBACK")
          return failure === undefined
            ? "created"
            : (failure as pg.DatabaseError).detail
        }
        /** Права наступної транзакції прийнятого — читання задач у A. */
        const readsTasks = async (user: string) => {
          await begin(one, as(user))
          const { rows } = await one.query<{ level: string }>(
            "SELECT DISTINCT level FROM simetra.rights_mine() WHERE object = 'task' AND action = 'read' AND scope = $1 ORDER BY level",
            [key("A")]
          )
          await one.query("ROLLBACK")
          return rows.map((r) => r.level)
        }

        // Чотири форми набору видачі: прийняття фіксується, наступна
        // транзакція діє за роллю набору (власник створює проєкт, решта —
        // ні), повторне прийняття тим самим секретом — `unknown`, і рядок
        // `failed` переживає COMMIT.
        for (const [name, project, reads] of [
          ["viewer", "no-right", ["scope"]],
          ["custom", "no-right", ["scope"]],
          ["container", "no-right", ["container"]],
          ["owner", "created", ["scope"]],
        ] as const) {
          const hash = await issue(`${name}@A`)
          expect(await accept(one, name, hash)).toEqual(accepted(`${name}@A`))
          await one.query("COMMIT")
          expect(await createProject(name)).toBe(project)
          expect(await readsTasks(name)).toEqual(reads)
          expect(await accept(one, name, hash)).toEqual({
            outcome: "failed",
            reason: "unknown",
          })
          await one.query("COMMIT")
        }
        const journal = await owner.query(
          `SELECT event, reason FROM simetra.invitation_journal WHERE actor = $1 ORDER BY seq`,
          [key("viewer")]
        )
        expect(journal.rows).toEqual([
          { event: "accepted", reason: null },
          { event: "failed", reason: "unknown" },
        ])

        // І11 (а): зміна призначення набору командою, що вже тримає рядок, —
        // крок 5 (`FOR SHARE`) чекає на її COMMIT і бачить зміну: `changed`.
        {
          const hash = await issue("changed@A")
          const version = (
            await owner.query<{ v: string }>(
              `SELECT version::text AS v FROM public.${ASSIGNMENTS} WHERE id = $1`,
              [key("assignment:changed@A")]
            )
          ).rows[0]!.v
          await begin(two, as("root"), {
            action: "administerRights",
            object: ASSIGNMENTS,
            root: key("assignment:changed@A"),
          })
          await two.query(
            `SELECT public.${ASSIGNMENTS}_save($1::jsonb, $2, NULL)`,
            [
              JSON.stringify({
                id: key("assignment:changed@A"),
                archetype: ORG_ADMIN_ID,
              }),
              version,
            ]
          )
          const pid = await pidOf(one)
          const answer = accept(one, "changed", hash)
          await waitingOn(pid)
          await two.query("COMMIT")
          expect(await answer).toEqual({ outcome: "failed", reason: "changed" })
          await one.query("COMMIT")
        }

        // Зміна призначення набору командою після виклику прийняття чекає на
        // його COMMIT; прийняття фіксується з набором видачі, зміну потім
        // судить ⊆ адміністратора.
        {
          const hash = await issue("waits@A")
          expect(await accept(one, "waits", hash)).toEqual(accepted("waits@A"))
          const version = (
            await owner.query<{ v: string }>(
              `SELECT version::text AS v FROM public.${ASSIGNMENTS} WHERE id = $1`,
              [key("assignment:waits@A")]
            )
          ).rows[0]!.v
          await begin(two, as("root"), {
            action: "administerRights",
            object: ASSIGNMENTS,
            root: key("assignment:waits@A"),
          })
          const pid = await pidOf(two)
          const changed = failureOf(
            (async () => {
              await two.query(
                `SELECT public.${ASSIGNMENTS}_save($1::jsonb, $2, NULL)`,
                [
                  JSON.stringify({
                    id: key("assignment:waits@A"),
                    archetype: ORG_ADMIN_ID,
                  }),
                  version,
                ]
              )
              await two.query("COMMIT")
            })()
          )
          await waitingOn(pid)
          expect(await failureOf(one.query("COMMIT"))).toBeUndefined()
          expect(await changed).toBeUndefined()
        }

        // І11 (б): призначення учаснику, що приймає, додане паралельно, —
        // чекає на COMMIT прийняття (замок рядка учасника кроку 4 і FK
        // суб'єкта); прийняття фіксується, додавання судить ⊆ адміністратора.
        {
          const hash = await issue("added@A")
          expect(await accept(one, "added", hash)).toEqual(accepted("added@A"))
          const assignment = randomUUID()
          await begin(two, as("root"), {
            action: "administerRights",
            object: ASSIGNMENTS,
            root: assignment,
          })
          const pid = await pidOf(two)
          const added = failureOf(
            (async () => {
              await two.query(
                `SELECT public.${ASSIGNMENTS}_save($1::jsonb, NULL, NULL)`,
                [
                  JSON.stringify({
                    id: assignment,
                    org_id: key("A"),
                    subject: key("added@A"),
                    archetype: TASK_VIEWER_ID,
                  }),
                ]
              )
              await two.query("COMMIT")
            })()
          )
          await waitingOn(pid)
          expect(await failureOf(one.query("COMMIT"))).toBeUndefined()
          expect(await added).toBeUndefined()
        }

        // І11 (в): дельта кастомної ролі набору в режимі обслуговування після
        // виклику — замки кроку 5 її не тримають (FK ТЧ бере `FOR KEY SHARE`
        // рядка ролі).
        {
          const hash = await issue("delta@A")
          expect(await accept(one, "delta", hash)).toEqual(accepted("delta@A"))
          const pid = await pidOf(owner)
          const delta = failureOf(
            seedUnderMaintenance(owner, async () => {
              await owner.query(
                "INSERT INTO public.org_roles_delta (id, org_id, parent_id, line_number, object, action, extent, effect) VALUES ($1, $2, $3, 1, 'project', 'create', 'any', 'allow')",
                [randomUUID(), key("A"), key("delta-role")]
              )
            })
          )
          await waitingOn(pid)
          expect(await failureOf(one.query("COMMIT"))).toBeUndefined()
          expect(await delta).toBeUndefined()
        }

        // І11 (г): зміна поза замками прийняття — глобальна роль прийнятому в
        // режимі обслуговування між викликом і COMMIT: права наприкінці
        // ширші за права початку, `escalation`, fail-closed.
        {
          const hash = await issue("global@A")
          expect(await accept(one, "global", hash)).toEqual(
            accepted("global@A")
          )
          await seedUnderMaintenance(owner, async () => {
            await owner.query(
              "INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ($1, $2, $3)",
              [randomUUID(), key("global"), GLOBAL_ADMIN_ID]
            )
          })
          expect(await failureOf(one.query("COMMIT"))).toMatchObject(ESCALATION)
        }
      } finally {
        for (const client of [one, two, owner]) {
          await client.query("ROLLBACK").catch(() => undefined)
          await client.end()
        }
      }
    })
  }, 300_000)
})
