import { randomUUID } from "node:crypto"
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
  type InvitationSecret,
  adminRoles,
  invitationSecret,
  leaksSecret,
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
      // Кожен виданий секрет і кожна відповідь прийняття — для пошуку секрету.
      const secrets: InvitationSecret[] = []
      const responses: unknown[] = []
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
          ["racing", { custom_role: "race-role" }],
          ["reissued", { archetype: TASK_VIEWER_ID }],
        ] as const
        await seedUnderMaintenance(owner, async () => {
          for (const user of [
            "root",
            "removed",
            "limited",
            ...pending.map(([name]) => name),
          ])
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
          for (const role of ["custom-role", "delta-role", "race-role"]) {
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
          // Без призначень: видалення учасника з призначенням FK не пускає.
          await member("removed@A", null)
        })

        /** Видача власником скоупу — своя закомічена транзакція. */
        const issue = async (member: string) => {
          const s = invitationSecret()
          secrets.push(s)
          await begin(one, as("root"), {
            action: "update",
            object: MEMBER,
            root: key(member),
          })
          await one.query(`SELECT public.${MEMBER}_invitation_issue($1, $2)`, [
            key(member),
            s.hash,
          ])
          await one.query("COMMIT")
          return s
        }
        const accept = async (
          client: pg.Client,
          user: string,
          s: InvitationSecret
        ) => {
          await begin(client, as(user))
          const { r } = (
            await client.query<{ r: unknown }>(
              "SELECT simetra.invitation_accept($1) AS r",
              [s.hash]
            )
          ).rows[0]!
          responses.push(r)
          return r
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
          const secret = await issue(`${name}@A`)
          expect(await accept(one, name, secret)).toEqual(accepted(`${name}@A`))
          await one.query("COMMIT")
          expect(await createProject(name)).toBe(project)
          expect(await readsTasks(name)).toEqual(reads)
          expect(await accept(one, name, secret)).toEqual({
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
        // прийняття чекає на її COMMIT і бачить зміну: `changed`. Чекає крок 5
        // (`FOR SHARE` рядка призначення); без нього чекав би крок 8 (рядок
        // версії прав скоупу), і повторна звірка дала б те саме `changed` —
        // тож кейс доводить серіалізацію, а не саме `FOR SHARE`.
        {
          const secret = await issue("changed@A")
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
          const answer = accept(one, "changed", secret)
          await waitingOn(pid)
          await two.query("COMMIT")
          expect(await answer).toEqual({ outcome: "failed", reason: "changed" })
          await one.query("COMMIT")
        }

        // Зміна призначення набору командою після виклику прийняття чекає на
        // його COMMIT; прийняття фіксується з набором видачі, зміну потім
        // судить ⊆ адміністратора.
        {
          const secret = await issue("waits@A")
          expect(await accept(one, "waits", secret)).toEqual(
            accepted("waits@A")
          )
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
          const secret = await issue("added@A")
          expect(await accept(one, "added", secret)).toEqual(
            accepted("added@A")
          )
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
          const secret = await issue("delta@A")
          expect(await accept(one, "delta", secret)).toEqual(
            accepted("delta@A")
          )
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

        // Дельта кастомної ролі набору в режимі обслуговування, відкрита до
        // виклику: замки кроку 5 її не тримають, звірка кроку 5 її ще не
        // бачить, а заповнення кроку 8 чекає на рядок версії прав скоупу, який
        // вона тримає. Повторна звірка після кроку 8 бачить нову дельту:
        // `changed`, заповнення відкочено, запис прибрано.
        {
          const secret = await issue("racing@A")
          let inserted!: () => void
          let release!: () => void
          const open = new Promise<void>((resolve) => (inserted = resolve))
          const gate = new Promise<void>((resolve) => (release = resolve))
          const delta = failureOf(
            seedUnderMaintenance(two, async () => {
              await two.query(
                "INSERT INTO public.org_roles_delta (id, org_id, parent_id, line_number, object, action, extent, effect) VALUES ($1, $2, $3, 1, 'project', 'create', 'any', 'allow')",
                [randomUUID(), key("A"), key("race-role")]
              )
              inserted()
              await gate
            })
          )
          await open
          const pid = await pidOf(one)
          const answer = accept(one, "racing", secret)
          await waitingOn(pid)
          release()
          expect(await delta).toBeUndefined()
          expect(await answer).toEqual({ outcome: "failed", reason: "changed" })
          await one.query("COMMIT")
          const state = await owner.query(
            `SELECT (SELECT user_id FROM public.${MEMBER} WHERE id = $1) AS user_id,
                    (SELECT count(*)::int FROM simetra.invitations WHERE member = $1) AS invitations,
                    (SELECT array_agg(event || '/' || coalesce(reason, '') ORDER BY seq) FROM simetra.invitation_journal WHERE member = $1) AS journal`,
            [key("racing@A")]
          )
          expect(state.rows).toEqual([
            {
              user_id: null,
              invitations: 0,
              journal: ["issued/", "failed/changed"],
            },
          ])
        }

        // І11 (г): зміна поза замками прийняття — глобальна роль прийнятому в
        // режимі обслуговування між викликом і COMMIT: права наприкінці
        // ширші за права початку, `escalation`, fail-closed.
        {
          const secret = await issue("global@A")
          expect(await accept(one, "global", secret)).toEqual(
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

        // Порядок замків: перевидача й видалення учасника беруть учасника,
        // потім запис (ядро, тригер існування). Сесія два тримає учасника
        // замком ядра, прийняття старим секретом чекає на нього, далі сесія
        // два доходить до запису й фіксується. Один порядок на всіх шляхах —
        // без взаємного блокування (40P01): перевидача замінила запис, тож
        // старий секрет — `unknown`; видалення прибрало учасника —
        // `member-gone`.
        for (const [name, action, lock, finish, reason] of [
          [
            "reissued",
            "update",
            "FOR NO KEY UPDATE",
            async () => {
              const s = invitationSecret()
              secrets.push(s)
              await two.query(
                `SELECT public.${MEMBER}_invitation_issue($1, $2)`,
                [key("reissued@A"), s.hash]
              )
            },
            "unknown",
          ],
          [
            "removed",
            "delete",
            "FOR UPDATE",
            async () => {
              await two.query(
                `SELECT public.${MEMBER}_delete($1, (SELECT version FROM public.${MEMBER} WHERE id = $1))`,
                [key("removed@A")]
              )
            },
            "member-gone",
          ],
        ] as const) {
          const secret = await issue(`${name}@A`)
          await begin(two, as("root"), {
            action,
            object: MEMBER,
            root: key(`${name}@A`),
          })
          await two.query(
            `SELECT 1 FROM public.${MEMBER} WHERE id = $1 ${lock}`,
            [key(`${name}@A`)]
          )
          const pid = await pidOf(one)
          const answer = accept(one, name, secret)
          await waitingOn(pid)
          expect(
            await failureOf(
              (async () => {
                await finish()
                await two.query("COMMIT")
              })()
            )
          ).toBeUndefined()
          expect(await answer).toEqual({ outcome: "failed", reason })
          await one.query("COMMIT")
          const attempts = await owner.query(
            `SELECT event, reason FROM simetra.invitation_journal WHERE actor = $1 ORDER BY seq`,
            [key(name)]
          )
          expect(attempts.rows).toEqual([{ event: "failed", reason }])
        }

        // Спроби одного актора — по черзі (advisory-замок кроку 2): за 9
        // невдалих спроб сесія один робить десяту без COMMIT, спроба сесії
        // два чекає на неї й після COMMIT рахує вже 10 — `rate-limited`, без
        // рядка журналу. Без замка друга спроба порахувала б 9 і пройшла б
        // до пошуку секрету.
        {
          await owner.query(
            `INSERT INTO simetra.invitation_journal (event, reason, actor)
             SELECT 'failed', 'unknown', $1 FROM generate_series(1, 9)`,
            [key("limited")]
          )
          const first = invitationSecret()
          const second = invitationSecret()
          secrets.push(first, second)
          expect(await accept(one, "limited", first)).toEqual({
            outcome: "failed",
            reason: "unknown",
          })
          const pid = await pidOf(two)
          const answer = accept(two, "limited", second)
          await waitingOn(pid)
          await one.query("COMMIT")
          expect(await answer).toEqual({
            outcome: "rate-limited",
            reason: "rate-limited",
          })
          await two.query("COMMIT")
          const attempts = await owner.query(
            `SELECT count(*)::int AS n FROM simetra.invitation_journal WHERE actor = $1 AND event = 'failed'`,
            [key("limited")]
          )
          expect(attempts.rows).toEqual([{ n: 10 }])
        }

        // Секрет не потрапляє ні у відповіді, ні в журнал, ні в записи; хеш —
        // лише в `secret_hash` запису, тож ця колонка поза пошуком.
        const stored = await owner.query(
          "SELECT (SELECT jsonb_agg(to_jsonb(j)) FROM simetra.invitation_journal j) AS journal, (SELECT jsonb_agg(to_jsonb(i) - 'secret_hash') FROM simetra.invitations i) AS invitations"
        )
        expect(
          leaksSecret(JSON.stringify([responses, stored.rows]), secrets)
        ).toBe(false)
      } finally {
        for (const client of [one, two, owner]) {
          await client.query("ROLLBACK").catch(() => undefined)
          await client.end()
        }
      }
    })
  }, 300_000)
})
