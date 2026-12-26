// Звуження вибору за полем форми на production-збірці шаблону: один прохід
// людини від накладної до договору з картки. Самі умови (порожнє, рядок ТЧ,
// групи) доводять тести `ui`; тут — те, що клієнт із форми доходить до
// переліку й запиту справжнього застосунку.
import { randomUUID } from "node:crypto"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

const ROLE = "WarehouseKeeper"

// Застосунок один на воркер: роль складу B має лише на час цього файлу
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    ROLE
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

test("a goods issue offers the contracts of its client, and a contract is created for a chosen client", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  // Засів уже несе договори: свої назви відрізають їх пошуком
  const tag = randomUUID().slice(0, 8)
  const create = async (name: string, values: Record<string, unknown>) => {
    const id = randomUUID()
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Catalog", name },
      id,
      values,
    })
    return id
  }
  const clientA = `Buyer ${tag} A`
  const clientB = `Buyer ${tag} B`
  // Вигаданий код: вісім цифр, яких засів не має
  const edrpou = String(Math.floor(Math.random() * 1e7) + 10_000_000)
  const a = await create("Client", { description: clientA, edrpou })
  const b = await create("Client", { description: clientB })
  const a1 = `Deal ${tag} 1`
  const a2 = `Deal ${tag} 2`
  const b1 = `Deal ${tag} 3`
  await create("Contract", { description: a1, owner: a })
  await create("Contract", { description: a2, owner: a })
  await create("Contract", { description: b1, owner: b })

  const issues = () =>
    app.query("SELECT client_id FROM app.goods_issue WHERE comment = $1", [tag])

  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const open = async (path: string) => {
      await page.goto(`${app.origin}/${path}`)
      await page.waitForSelector("html[data-hydrated]")
    }
    const client = page.getByRole("combobox", { name: "Client" })
    const contract = page.getByRole("combobox", { name: "Contract" })
    const options = page.getByRole("option")
    // Під збігами стоять дії поля; збіги звіряються окремо від них
    const ACTION = /^(Pick from the list|Create «.*»)$/
    const matches = options.filter({ hasNotText: ACTION })
    const actions = options.filter({ hasText: ACTION })
    const choose = async (field: typeof client, name: string) => {
      await field.fill(name)
      await page.getByRole("option", { name, exact: true }).click()
      await expect(field).toHaveValue(name)
    }
    /** Увесь перелік договорів цього прогону, який пропонує поле. */
    const offered = async (names: readonly string[]) => {
      await contract.fill(`Deal ${tag}`)
      await expect(matches).toHaveText([...names])
      await expect(actions).toHaveText([
        "Pick from the list",
        `Create «Deal ${tag}»`,
      ])
      // Закрити без вибору: набране не стає значенням
      await contract.press("Escape")
      await expect(options).toHaveCount(0)
    }

    await open("goods-issues/new")
    await offered([a1, a2, b1])

    // Клієнта знаходить і частина його коду ЄДРПОУ: рядок каже, за чим
    await client.fill(edrpou.slice(1))
    await expect(matches).toHaveText([`${clientA}EDRPOU code: ${edrpou}`])
    await matches.click()
    await expect(client).toHaveValue(clientA)
    await offered([a1, a2])
    await choose(contract, a2)

    // Зміна клієнта не забирає введене, а перелік уже нового клієнта
    await choose(client, clientB)
    await expect(contract).toHaveValue(a2)
    await offered([b1])
    await expect(contract).toHaveValue(a2)

    // Сервер чужого договору не приймає: відмова біля поля, введене ціле
    await page.locator('[data-field="date"]').fill("2026-12-20T10:00")
    await page.locator('[data-field="comment"]').fill(tag)
    const save = page.getByRole("button", { name: "Save", exact: true })
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      await save.click()
      await expect(contract).toHaveAccessibleDescription(
        /This record does not match the other fields/
      )
      await expect(contract).toBeInViewport()
      await expect(contract).toHaveValue(a2)
      await expect(client).toHaveValue(clientB)
    }
    expect(await issues()).toEqual([])
    await choose(contract, b1)
    await save.click()
    await expect(page).toHaveURL(/\/goods-issues\/[0-9a-f-]{36}$/)
    expect(await issues()).toEqual([{ client_id: b }])
    await page.setViewportSize({ width: 1280, height: 844 })

    // Договір із картки: клієнта вибирають у полі власника
    const own = `Deal ${tag} 4`
    await open("contracts/new")
    await page.getByRole("textbox", { name: "description" }).fill(own)
    await choose(page.getByRole("combobox", { name: "Owner" }), clientB)
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page).toHaveURL(/\/contracts\/[0-9a-f-]{36}$/)
    expect(
      await app.query(
        "SELECT owner_id FROM app.contract WHERE description = $1",
        [own]
      )
    ).toEqual([{ owner_id: b }])
  } finally {
    await context.close()
    await app.query("DELETE FROM app.goods_issue WHERE comment = $1", [tag])
    await app.query("DELETE FROM app.contract WHERE owner_id IN ($1, $2)", [
      a,
      b,
    ])
    await app.query("DELETE FROM app.client WHERE id IN ($1, $2)", [a, b])
  }
})
