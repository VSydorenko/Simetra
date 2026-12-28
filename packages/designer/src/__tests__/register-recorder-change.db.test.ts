import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  type Operation,
} from "simetra/model"
import { fromPgPool } from "simetra/server"
import {
  heldPostingTarget,
  postingRuntimeFiles,
} from "./posting-runtime.support"
import { WRITER, document, pricesLayer } from "./register-recorder.support"
import { applyOn, planOn, seedMember, sessionOf } from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Перехід регістра на період «за реєстратором» і назад на базі з проведеними
 * документами (`docs/architecture/registers.md` «Зміна періодичності»). DB, бо
 * предмет — записи, що лишилися на початку старого періоду, і заміна функції
 * зрізу разом із її правами.
 */

const DAY = "2026-03-05"
const at = (hour: string) => `${DAY}T${hour}:00:00Z`

const target = heldPostingTarget(pricesLayer("Day"))
let opened: Awaited<ReturnType<typeof target.open>>
let user = ""

beforeAll(async () => {
  opened = await target.open()
  user = (await seedMember(opened.owner, [opened.users.org!], [WRITER])).user
}, 120_000)
afterAll(() => target.close(), 60_000)

const modelOf = async (periodicity: string): Promise<CompiledModel> => {
  const { model } = await compile(
    await postingRuntimeFiles(pricesLayer(periodicity))
  )
  return model!
}

/** Команди за моделлю `model`; роль входу живе лише тут: план її не терпить. */
async function commandsOf(model: CompiledModel, operations: object[]) {
  const login = heldLogin(() => opened.url, "register_recorder_change")
  try {
    const env: Env = {
      ...opened,
      ...(await login.open()),
      model,
      catalog: buildRuntimeCatalog(model),
    }
    const commands = await runtime(env, fromPgPool(env.direct), {
      objectModules: {},
    })
    await commands.run(sessionOf(user), operations as Operation[])
  } finally {
    await login.close()
  }
}

const post = (id: string) => ({
  action: "post",
  object: document("Quote"),
  id,
})
const create = (id: string, date: string, item: number, amount: number) => ({
  action: "create",
  object: document("Quote"),
  id,
  // `other` — другий рух документа; ключі різних документів не перетинаються
  values: { org: opened.users.org, date, item, other: -item, amount },
})

/** Ціна «до себе» документа `id` на його момент. */
async function before(id: string, date: string, item: number) {
  const { rows } = await opened.owner.query<{ amount: number }>(
    "SELECT s.amount FROM public.prices_slice_last($1, 'quote', $2) s WHERE s.item = $3",
    [date, id, item]
  )
  return rows.map((r) => r.amount)
}

async function sliceFunctions() {
  const { rows } = await opened.owner.query<{
    args: string
    readers: string[]
  }>(
    `SELECT pg_get_function_identity_arguments(p.oid) AS args,
            (SELECT array_agg(r ORDER BY r) FROM unnest($2::text[]) r
              WHERE has_function_privilege(r, p.oid, 'EXECUTE')) AS readers
       FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.proname = $1`,
    [
      "prices_slice_last",
      [
        PROVIDER_API_ROLES.user,
        PLATFORM_ROLES.command,
        PROVIDER_API_ROLES.anonymous,
        "public",
      ],
    ]
  )
  return rows
}

it("Day to Recorder: old records stay at the start of the day until the documents are posted again; the way back is refused", async () => {
  const [day, recorder] = [await modelOf("Day"), await modelOf("Recorder")]
  const [morning, evening] = [randomUUID(), randomUUID()]
  const item = 1
  // За `Day` один ключ — один запис на день, тож вечірній документ дня свій
  await commandsOf(day, [
    create(morning, at("09"), item, 10),
    post(morning),
    create(evening, "2026-03-06T15:00:00Z", item, 20),
    post(evening),
  ])
  const [old, ...overloads] = await sliceFunctions()
  expect(overloads).toEqual([])
  expect(old!.args).toBe("p_at timestamp with time zone")

  const outcome = await applyOn(opened.url, recorder)
  expect(outcome.status, JSON.stringify(outcome.diagnostics)).toBe("committed")
  expect(await planOn(opened.url, recorder)).toMatchObject({
    status: "unchanged",
  })
  // Функція одна: старе перевантаження зробило б виклик неоднозначним
  const now = await sliceFunctions()
  expect(now).toHaveLength(1)
  expect(now[0]!.args).toContain("p_recorder_id")
  expect(now[0]!.readers).toEqual(old!.readers)
  expect(now[0]!.readers).not.toContain("public")
  expect(now[0]!.readers).toContain(PROVIDER_API_ROLES.user)

  // Запис на початку дня раніший за момент документа: він бачить себе
  expect(await before(morning, at("09"), item)).toEqual([10])
  const { rows } = await opened.owner.query<{ version: number }>(
    "SELECT version::int AS version FROM public.quote WHERE id = $1",
    [morning]
  )
  await commandsOf(recorder, [
    {
      action: "update",
      object: document("Quote"),
      id: morning,
      values: { amount: 11 },
      expectedVersion: rows[0]!.version,
    },
    post(morning),
  ])
  expect(await before(morning, at("09"), item)).toEqual([])
  // Неперепроведений вечірній бачить себе й далі
  expect(await before(evening, "2026-03-06T15:00:00Z", item)).toEqual([20])

  const back = await planOn(opened.url, day)
  expect(back.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        severity: "error",
        code: "plan.register-period-untruncated",
        params: expect.objectContaining({ rows: 2, periodicity: "Day" }),
      }),
    ])
  )
}, 180_000)
