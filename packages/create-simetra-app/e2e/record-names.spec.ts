// Чим запис зветься на екрані (#1736), на накладці з екранами файлів і
// посиланнями клієнта: файл — своїм іменем, запис без назви чи закритий —
// словами, а ключа людина не бачить. Стани назви в кожному місці показу
// доводять тести `ui`; тут — справжні права, пошук бази, гідратація й телефон.
import { randomUUID } from "node:crypto"
import type { Browser, Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { fileObjectKey } from "simetra/model"
import clientCatalog from "../template/generated/client-catalog.json" with { type: "json" }
import { expect, test, type App } from "./fixtures"
import { send } from "./http"

test.use({ recordNames: true, files: true })

const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    "ClientFileUploader"
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

const CLIENT_FILE = clientCatalog.objects.find(
  ({ name }) => name === "ClientFile"
)!.id

/** Файл B справжнім маршрутом: рядка без байтів база не прийме. */
async function upload(
  app: App,
  name: string,
  fields?: { description: string }
): Promise<string> {
  const body = Buffer.from("scan")
  const reply = await send(app, {
    method: "POST",
    path: `/api/files/${CLIENT_FILE}`,
    headers: {
      origin: app.origin,
      "sec-fetch-site": "same-origin",
      "content-type": "text/plain",
      "content-length": String(body.length),
      "x-simetra-file": Buffer.from(JSON.stringify({ name, fields })).toString(
        "base64url"
      ),
      cookie: app.users.b.cookie,
    },
    body,
  })
  expect(reply.status, reply.text).toBe(201)
  return String((JSON.parse(reply.text) as { id: string }).id)
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const UNNAMED = "Untitled"
const CLOSED = "no access"

/**
 * Два файли й п'ять клієнтів: картка B, на якій стоять посилання; клієнт B, чию
 * назву стерто; чужий клієнт; двоє, чиї довгі назви різняться лише кінцем. Назва з самих пробілів — форма старих записів, яку
 * команда вже не прийме, тож її пише SQL.
 */
async function records(app: App) {
  // Літера: тег на зразок `91e39425` адреса прочитала б числом
  const tag = `t${randomUUID().slice(0, 8)}`
  const { runtime, claims } = app.runtimeAdmin
  const [card, unnamed, closed] = [randomUUID(), randomUUID(), randomUUID()]
  const twins = ["North", "South"].map((end) => ({
    id: randomUUID(),
    name: `${tag} Limited Liability Company of Wholesale Trade ${end}`,
  }))
  for (const [id, owner, description] of [
    [card, app.users.b.id, `Card ${tag}`],
    [unnamed, app.users.b.id, `Erased ${tag}`],
    [closed, app.users.a.id, `Foreign ${tag}`],
    ...twins.map(({ id, name }) => [id, app.users.b.id, name] as const),
  ] as const)
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Catalog", name: "Client" },
      id,
      values: { description, owner },
    })
  const [erased] = await app.query<{ code: string }>(
    "UPDATE app.client SET description = '  ' WHERE id = $1 RETURNING code",
    [unnamed]
  )
  const fileName = `scan-${tag}.pdf`
  const fileTitle = `Rental agreement ${tag}`
  const longName = `${tag} ${"very long name of a scanned page ".repeat(8)}.pdf`
  const file = await upload(app, fileName, { description: fileTitle })
  const long = await upload(app, longName)
  return {
    ...{ tag, card, unnamed, closed, file, long },
    ...{ fileName, fileTitle, longName },
    twins: twins.map(({ name }) => name),
    code: erased!.code,
    /** Посилання картки, записані повз форму: такий запис уже міг бути в базі. */
    refer: (partner: string | null, attachment: string | null) =>
      app.query(
        "UPDATE app.client SET partner_id = $2, attachment_id = $3 WHERE id = $1",
        [card, partner, attachment]
      ),
    async stored() {
      const [row] = await app.query<{
        partner: string | null
        attachment: string | null
      }>(
        "SELECT partner_id AS partner, attachment_id AS attachment FROM app.client WHERE id = $1",
        [card]
      )
      return row
    },
    async undo() {
      // Картка — перша: на решту рядків посилається вона
      for (const id of [card, unnamed, closed, ...twins.map((t) => t.id)])
        await app.query("DELETE FROM app.client WHERE id = $1", [id])
      // Бакет прогону має лишитися порожнім
      const { s3, bucket } = app.files!
      for (const id of [file, long])
        await s3.deleteObject({
          Bucket: bucket,
          Key: fileObjectKey(CLIENT_FILE, id),
        })
    },
  }
}

type Records = Awaited<ReturnType<typeof records>>

const field = (page: Page, name: string) =>
  page.getByRole("combobox", { name, exact: true })
const cell = (page: Page, id: string, name: string) =>
  page.locator(`[data-row-key="${id}"] [data-field="${name}"]`)
const save = (page: Page) =>
  page.getByRole("button", { name: "Save", exact: true })

/** Обране без назви: слова стоять підказкою, а тексту в полі немає. */
async function expectWords(page: Page, name: string, words: string) {
  await expect(field(page, name)).toHaveAttribute("placeholder", words)
  await expect(field(page, name)).toHaveValue("")
}

/**
 * Усе, що людина читає на сторінці, разом зі значеннями й підказками полів.
 * Поруч із вибором бібліотека тримає схований `input` форми з ключем: його не
 * видно й не озвучено.
 */
const readable = (page: Page) =>
  page.evaluate(() =>
    [
      document.title,
      document.body.innerText,
      ...[
        ...document.querySelectorAll("input:not([aria-hidden=true]), textarea"),
      ].flatMap((node) => {
        const { value, placeholder } = node as HTMLInputElement
        return [value, placeholder]
      }),
    ].join("\n")
  )

async function scenario(
  { app, browser }: { app: App; browser: Browser },
  width: number,
  run: (
    page: Page,
    open: (path: string) => Promise<void>,
    records: Records
  ) => Promise<void>
) {
  const made = await records(app)
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width, height: 844 })
    const open = async (path: string) => {
      await page.goto(`${app.origin}/${path}`)
      await page.waitForSelector("html[data-hydrated]")
    }
    await run(page, open, made)
  } finally {
    await context.close()
    await made.undo()
  }
}

for (const width of [1280, 390]) {
  test(`a file is named by its file name and found by both names, ${width} px wide`, async ({
    app,
    browser,
  }) => {
    await scenario({ app, browser }, width, async (page, open, made) => {
      const { fileName, fileTitle, longName, file, long } = made
      const row = page.locator("[data-row-key]")
      const search = page.getByRole("textbox", { name: "Search" })

      await open("client-files")
      for (const [text, found] of [
        [fileName, file],
        [fileTitle, file],
        [longName, long],
      ] as const) {
        await search.fill(text)
        await expect(row).toHaveCount(1)
        await expect(row).toHaveAttribute("data-row-key", found)
        await expect(row).toContainText(found === file ? fileName : longName)
      }

      await open(`client-files/${file}`)
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        `Client files ${fileName}`
      )
      await open(`client-files/${long}`)
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        `Client files ${longName}`
      )
      // Довге ім'я сторінки не розсуває
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth)
      ).toBeLessThanOrEqual(width)

      await open(`clients/${made.card}`)
      const attachment = field(page, "Attachment")
      const option = page.getByRole("option")
      // Довге ім'я переліку не розсуває: три рядки, а ціле — у підказці
      await attachment.fill(longName.slice(0, 20))
      const text = option.first().getByTitle(longName, { exact: true })
      await expect(text).toBeVisible()
      expect(
        await text.evaluate((el) => el.scrollHeight > el.clientHeight)
      ).toBe(true)
      const list = await page.locator(".simetra-combobox__popup").boundingBox()
      const input = await attachment.boundingBox()
      expect(list!.width).toBeLessThanOrEqual(input!.width + 1)
      // За іменем файл каже себе сам, за найменуванням — ще й чим його знайдено
      await attachment.fill(fileName)
      await expect(option.first()).toHaveText(fileName)
      await attachment.fill(fileTitle)
      await expect(option.first()).toHaveText(
        `${fileName}Description: ${fileTitle}`
      )
      await option.first().click()
      await expect(attachment).toHaveValue(fileName)
      await save(page).click()
      await expect
        .poll(async () => (await made.stored())?.attachment)
        .toBe(file)

      await page.reload()
      await page.waitForSelector("html[data-hydrated]")
      await expect(attachment).toHaveValue(fileName)
    })
  })

  test(`a reference to a nameless and to a closed record is words, never a key, ${width} px wide`, async ({
    app,
    browser,
  }) => {
    await scenario({ app, browser }, width, async (page, open, made) => {
      for (const [partner, words] of [
        [made.unnamed, UNNAMED],
        [made.closed, CLOSED],
      ] as const) {
        await made.refer(partner, made.file)
        await open(`clients/${made.card}`)
        await expectWords(page, "Partner", words)
        // Каталог користувачів людині закрито цілком
        await expectWords(page, "Owner", CLOSED)
        await expect(field(page, "Attachment")).toHaveValue(made.fileName)
        expect(await readable(page)).not.toMatch(UUID)

        await open(`clients?q=${made.tag}`)
        await expect(cell(page, made.card, "partner")).toHaveText(words)
        await expect(cell(page, made.card, "attachment")).toHaveText(
          made.fileName
        )
        expect(await readable(page)).not.toMatch(UUID)
      }

      // Переліком запис без назви відрізняє код
      await open(`clients/${made.card}`)
      await field(page, "Partner").fill(made.code)
      const option = page.getByRole("option").first()
      await expect(option).toHaveText(`${UNNAMED}Code: ${made.code}`)
      expect(await readable(page)).not.toMatch(UUID)
      await option.click()
      await expectWords(page, "Partner", UNNAMED)
      await save(page).click()
      await expect
        .poll(async () => (await made.stored())?.partner)
        .toBe(made.unnamed)
    })
  })
}

test("on a phone names that differ only in the end are told apart in the choice", async ({
  app,
  browser,
}) => {
  await scenario({ app, browser }, 390, async (page, open, made) => {
    await open(`clients/${made.card}`)
    await field(page, "Partner").fill(`${made.tag} Limited`)
    await expect(page.getByRole("option").first()).toHaveText(made.twins[0]!)
    for (const name of made.twins) {
      const text = page.getByRole("option").getByTitle(name, { exact: true })
      await expect(text).toBeVisible()
      // Назва займає кілька рядків і видна вся
      const { isOneLine, isCut } = await text.evaluate((el) => ({
        isOneLine:
          el.clientHeight < 2 * parseFloat(getComputedStyle(el).fontSize),
        isCut: el.scrollHeight > el.clientHeight,
      }))
      expect(isOneLine).toBe(false)
      expect(isCut).toBe(false)
    }
  })
})

// Сенсорна клавіатура може не послати `Backspace`, тож тут лише введення
test("on a phone a typed and erased character clears a nameless choice", async ({
  app,
  browser,
}) => {
  await scenario({ app, browser }, 390, async (page, open, made) => {
    await made.refer(made.unnamed, null)
    await open(`clients/${made.card}`)
    const partner = field(page, "Partner")
    await expectWords(page, "Partner", UNNAMED)
    await partner.fill("x")
    await partner.fill("")
    // Дотик поза переліком: доки він відкритий, решта сторінки недоступна
    await page.mouse.click(5, 5)
    await expect(page.getByRole("listbox")).toHaveCount(0)
    await expect(partner).toHaveValue("")
    await expect(partner).not.toHaveAttribute("placeholder")
    await save(page).click()
    await expect.poll(async () => (await made.stored())?.partner).toBeNull()
  })
})
