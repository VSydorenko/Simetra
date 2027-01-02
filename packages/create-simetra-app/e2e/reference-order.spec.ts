// Список за назвою посилання (спека динамічних списків §5.1): натиск на «Client»
// в обидва боки, порожні — наприкінці, посилання відтворює список; «Owner»,
// чиїх назв B не бачить, теж сортується, а назв не видає.
import { randomUUID } from "node:crypto"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

const ROLE = "WarehouseKeeper"
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    ROLE
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

test("goods issues are sorted by the name of the client both ways", async ({
  app,
  browser,
}, testInfo) => {
  const tag = randomUUID().slice(0, 8)
  const { runtime, claims } = app.runtimeAdmin
  const clients = { alpha: randomUUID(), beta: randomUUID() }
  for (const [name, id] of Object.entries(clients))
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Catalog", name: "Client" },
      id,
      values: {
        description: `${name} ${tag}`,
        // Контрагентів кладовик бачить усіх, а користувачів — жодного.
        owner: name === "beta" ? app.users.a.id : app.users.b.id,
      },
    })
  const issues = [clients.beta, null, clients.alpha].map((client) => ({
    id: randomUUID(),
    client,
  }))
  for (const { id, client } of issues) {
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Document", name: "GoodsIssue" },
      id,
      values: { date: "2026-12-25T09:00:00Z", comment: tag },
    })
    await app.query("UPDATE app.goods_issue SET client_id = $2 WHERE id = $1", [
      id,
      client,
    ])
  }

  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const filter = encodeURIComponent(JSON.stringify({ comment: { eq: tag } }))
    await page.goto(`${app.origin}/goods-issues?filter=${filter}`)
    await page.waitForSelector("html[data-hydrated]")
    const shown = () =>
      page.locator('[data-row-key] [data-field="client"]').allTextContents()
    const header = page.getByRole("columnheader", { name: "Client" })
    const press = () => header.getByRole("button").first().click()

    await press()
    await expect(header).toHaveAttribute("aria-sort", "ascending")
    await expect.poll(shown).toEqual([`alpha ${tag}`, `beta ${tag}`, ""])
    await page.screenshot({ path: testInfo.outputPath("ascending.png") })
    await press()
    await expect(header).toHaveAttribute("aria-sort", "descending")
    const descending = [`beta ${tag}`, `alpha ${tag}`, ""]
    await expect.poll(shown).toEqual(descending)
    await page.screenshot({ path: testInfo.outputPath("descending.png") })
    expect(new URL(page.url()).searchParams.get("sort")).toBe("-client")

    const other = await context.newPage()
    await other.goto(page.url())
    await expect
      .poll(() =>
        other.locator('[data-row-key] [data-field="client"]').allTextContents()
      )
      .toEqual(descending)

    const byOwner = encodeURIComponent(
      JSON.stringify({ description: { contains: tag } })
    )
    const clientsUrl = `${app.origin}/clients?sort=-owner&filter=${byOwner}`
    await page.goto(clientsUrl)
    await page.waitForSelector("html[data-hydrated]")
    await page.getByRole("button", { name: "Settings…" }).click()
    await page.getByRole("checkbox", { name: "Owner", exact: true }).click()
    const chosen =
      "SELECT 1 FROM app.personal_variants WHERE document_kind = 'listVariant' AND jsonb_array_length(body->'columns') = 4"
    await expect.poll(() => app.query(chosen)).toHaveLength(1)
    const html = await (await page.goto(clientsUrl))!.text()
    await page.waitForSelector("html[data-hydrated]")
    await expect
      .poll(() =>
        page.locator('[data-row-key] [data-field="owner"]').allTextContents()
      )
      .toEqual(["no access", "no access"])
    await page.screenshot({ path: testInfo.outputPath("no-access.png") })
    // Назви схованого немає ні в HTML сервера, ні на сторінці.
    for (const text of [html, await page.content()])
      expect(text).not.toContain("User A")
  } finally {
    await context.close()
    await app.query(
      "DELETE FROM app.personal_variants WHERE document_kind = 'listVariant'"
    )
    await app.query("DELETE FROM app.goods_issue WHERE comment = $1", [tag])
    await app.query("DELETE FROM app.client WHERE description LIKE $1", [
      `% ${tag}`,
    ])
  }
})
