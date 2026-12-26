import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { MetadataRef, ObjectModule, Operation } from "simetra/model"
import { fromPgPool } from "simetra/server"
import {
  TASK_WRITER_ID,
  tenantSelfService,
  writeRoles,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { policyDomain, profileLayer } from "../../../simetra/test/support"
import { commandRefusal, seedRuntimeActor, sessionOf } from "./support/db"
import {
  ORGANIZATION,
  createOrganization,
  heldLogin,
  heldTarget,
  objectOf,
  runtime,
  user,
  type Env,
} from "./tenant-creation.support"

/**
 * Документ наскрізь через справжній рантайм T3 (Документ §5.11):
 * `run` створює й змінює документ з ТЧ, `read` читає картку, список і ТЧ
 * власника; інваріанти рівня T3 — ключ призначає клієнт, префікс номера
 * не протікає між фазами й до учасника-творця кореня, дубль номера дає
 * реєстр. DB, бо ядро, тригер нумерації, RLS і `COMMIT` судить лише
 * Postgres. `Task` лишається з типовою нумерацією документа: власний
 * нумерований вид потрібен префіксу й дублю номера, а друга фікстура лише
 * подвоїла б ролі.
 */

const TASK: MetadataRef = { kind: "Document", name: "Task" }
const SECTION = "checklist"
const FIRST = randomUUID()
const SECOND = randomUUID()

const target = heldTarget(
  () => policyDomain(tenantSelfService(), writeRoles(), profileLayer()),
  async (owner) => {
    const actor = await seedRuntimeActor(owner, [TASK_WRITER_ID])
    return { writer: actor.user, org: actor.org }
  }
)
let url = ""
const login = heldLogin(() => url, "document_runtime")
let env: Env

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
}, 120_000)
// Роль входу — раніше за ціль: її прибирання відкликає `CONNECT` на базі цілі
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

type Modules = Record<string, ObjectModule<object>>
const rt = (objectModules: Modules = {}) =>
  runtime(env, fromPgPool(env.direct), { objectModules })

const task = () => objectOf(env, TASK)
const writer = () => sessionOf(env.users.writer!)
const checklistKey = () =>
  task().tabularSections.find((s) => s.name === SECTION)!.keyName

const createTask = (
  values: Record<string, unknown> = {},
  extra: Partial<Extract<Operation, { action: "create" }>> = {}
): Extract<Operation, { action: "create" }> => ({
  action: "create",
  object: TASK,
  id: randomUUID(),
  values: { org: env.users.org, date: new Date().toISOString(), ...values },
  ...extra,
})

/** Номер документа з бази: ставить тригер, а не клієнт. */
const numberOf = async (id: string) =>
  (
    await env.owner.query<{ n: string }>(
      "SELECT number AS n FROM public.task WHERE id = $1",
      [id]
    )
  ).rows[0]!.n

describe("document through the command runtime", () => {
  it("creates and updates a document with a section, reads the card, the list and the owner section", async () => {
    const commands = await rt()
    const id = randomUUID()
    const line = randomUUID()
    const key = checklistKey()
    const created = await commands.run(
      writer(),
      createTask(
        {},
        {
          id,
          tabularSections: { [SECTION]: [{ [key]: line, note: "first" }] },
        }
      )
    )
    const version = created.operations[0]!.row![task().versionName] as number
    expect(created.changes).toHaveLength(1)

    const updated = await commands.run(writer(), {
      action: "update",
      object: TASK,
      id,
      expectedVersion: version,
      tabularSections: { [SECTION]: [{ [key]: line, note: "second" }] },
    })
    const changed = updated.operations[0]!.row![task().versionName] as number
    expect(changed).toBeGreaterThan(version)

    // Рівні рядки теж підіймають версію: форма тримає рядки закритими, доки не
    // прочитає новішої за ту, яку замінила.
    const same = await commands.run(writer(), {
      action: "update",
      object: TASK,
      id,
      expectedVersion: changed,
      tabularSections: { [SECTION]: [{ [key]: line, note: "second" }] },
    })
    expect(same.operations[0]!.row![task().versionName]).toBeGreaterThan(
      changed
    )

    const card = await commands.read(writer(), {
      object: TASK,
      id,
      tabularSections: true,
    })
    const lines = card.rows[0]!.tabularSections as Record<
      string,
      Record<string, unknown>[]
    >
    expect(card.rows[0]![task().keyName]).toBe(id)
    expect(lines[SECTION]).toEqual([
      expect.objectContaining({ [key]: line, note: "second" }),
    ])

    const list = await commands.read(writer(), { object: TASK, limit: 50 })
    expect(list.rows.map((r) => r[task().keyName])).toContain(id)

    const owned = await commands.read(writer(), {
      object: TASK,
      tabularSection: SECTION,
      owner: id,
    })
    expect(owned.rows).toEqual([
      expect.objectContaining({ [key]: line, note: "second" }),
    ])
  })

  // T3-половина: ключ документа призначає клієнт, `create` без `id` не
  // дістається бази — інакше ядро дало б рядок із ключем, якого T3 не знає
  it("a create without an id is command.invalid on the key", async () => {
    const commands = await rt()
    const withoutId = createTask()
    delete withoutId.id
    expect(await commandRefusal(commands.run(writer(), withoutId))).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      path: "ref",
      pathKind: "attribute",
      object: TASK,
    })
  })

  // Префікс належить корінню своєї фази; наступна фаза пакета його не
  // успадковує, а номер першої дістає префікс
  it("the prefix of the first create does not reach the number of the next one", async () => {
    const commands = await rt({
      "Document.Task": {
        beforeWrite: ({ ctx, draft }) =>
          ctx.id === FIRST ? { ...draft, numberPrefix: "AB-" } : draft,
      },
    })
    await commands.run(writer(), [
      createTask({}, { id: FIRST }),
      createTask({}, { id: SECOND }),
    ])
    expect(await numberOf(FIRST)).toMatch(/^AB-\d+$/)
    expect(await numberOf(SECOND)).toMatch(/^\d+$/)
  })

  // Напрям «учасник творця»: префікс кореня не діє на рядок учасника, якого
  // створює функція кореня з перемиканням контексту
  // (`docs/architecture/numbering.md` «Префікс»)
  it("the creator member row does not take the prefix of the root", async () => {
    const commands = await rt({
      "Catalog.Organization": {
        beforeWrite: ({ draft }) => ({ ...draft, numberPrefix: "AB-" }),
      },
    })
    const creator = await user(env)
    const organization = objectOf(env, ORGANIZATION)
    const created = await commands.run(sessionOf(creator), createOrganization())
    const root = created.operations[0]!.row![organization.keyName] as string
    const { rows } = await env.owner.query<{ root: string; member: string }>(
      `SELECT (SELECT code FROM public.organization WHERE id = $1) AS root,
              (SELECT code FROM public.org_member WHERE org_id = $1) AS member`,
      [root]
    )
    expect(rows[0]!.root).toMatch(/^AB-\d+$/)
    expect(rows[0]!.member).toMatch(/^\d+$/)
  })

  // Унікальність номера тримає реєстр, а не `UNIQUE` шапки
  it("a duplicate number is command.constraint unique on the number", async () => {
    const commands = await rt()
    const number = task().numbering!.attribute
    await commands.run(writer(), createTask({ [number]: "DUP-1" }))
    expect(
      await commandRefusal(
        commands.run(writer(), createTask({ [number]: "DUP-1" }))
      )
    ).toEqual({
      fate: "not_applied",
      code: "command.constraint",
      kind: "unique",
      attributes: ["number"],
      object: TASK,
    })
  })
})
