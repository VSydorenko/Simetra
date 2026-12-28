// Запис у картці Client (сценарії 4–6 спеки П4-D §8.1) на production-збірці.
// Кінцева умова — стан DOM і тіла відповідей `dataFn` з мережевого
// журналу Playwright. Кадри пише `requestAnimationFrame`, тож `page.clock` тут
// не вживається: він підміняє rAF і оракул кадрів нічого б не бачив.
// Суб'єкт у браузері — B (рядки за правом `own`); зміну «другого автора» робить
// інший сеанс того самого суб'єкта через `app.runtimeB`.
import type { Browser, Page } from "@playwright/test"
import {
  pressSignOut,
  contextWithCookie,
  freshSession,
  menuLink,
  refuseCountryWrite,
  watchDataFn,
  watchSignOut,
} from "./browser"
import { decodeResponse } from "./serialization"
import { test, expect, type App } from "./fixtures"

const OBJECT = { kind: "Catalog", name: "Client" } as const
const SAVE = /Save|Зберегти/
const TAKE_SERVER = /Discard all my changes|Відкинути всі мої зміни/

/** Стан картки в одному кадрі: усе, чим картка могла б блимнути. */
interface CardFrame {
  /** Значення поля шапки, яке бачить користувач; `null` — поля в кадрі немає. */
  value: string | null
  /** Серверне значення поруч із правкою (`conflict`); `null` — його немає. */
  server: string | null
  /** Стан чернетки (`data-draft`). */
  draft: string | null
  /** Код відмови біля поля (`data-field-error`). */
  fieldError: string | null
}

/**
 * Записувач кадрів картки: стан на кожен `requestAnimationFrame`, сусідні
 * однакові кадри зливаються. `[data-server] [data-field]` виключено: у
 * `conflict` поле повторюється в серверному рядку.
 */
async function recordCardFrames(page: Page, field: string): Promise<void> {
  await page.addInitScript((name) => {
    const frames: CardFrame[] = []
    const text = (selector: string) =>
      document.querySelector(selector)?.textContent ?? null
    const sample = () => {
      // Редактор (`input`) або показ (`span`, поки запис іде й поле не
      // редагується): значення, яке бачить користувач, у обох випадках
      const input = document.querySelector<HTMLElement>(
        `[data-field="${name}"]:not([data-server] [data-field])`
      )
      const next: CardFrame = {
        value:
          input === null
            ? null
            : input instanceof HTMLInputElement
              ? input.value
              : input.textContent,
        server: text(`[data-server="${name}"]`),
        draft:
          document
            .querySelector("[data-region=card]")
            ?.getAttribute("data-draft") ?? null,
        fieldError:
          document
            .querySelector("[data-field-error]")
            ?.getAttribute("data-field-error") ?? null,
      }
      const last = frames[frames.length - 1]
      if (last === undefined || JSON.stringify(last) !== JSON.stringify(next))
        frames.push(next)
    }
    ;(window as unknown as { __cardFrames: CardFrame[] }).__cardFrames = frames
    const tick = () => {
      sample()
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }, field)
}

const cardFrames = (page: Page): Promise<CardFrame[]> =>
  page.evaluate(
    () => (window as unknown as { __cardFrames: CardFrame[] }).__cardFrames
  )

/** Кадри від останнього кадру, що вже був до дії (він показує її початок). */
async function framesSince(page: Page, before: number): Promise<CardFrame[]> {
  return (await cardFrames(page)).slice(Math.max(before - 1, 0))
}

const editor = (page: Page, field: string) =>
  page.locator(`input[data-field="${field}"]:not([data-server] [data-field])`)

/** Рядок B за описом: id і версія для зовнішньої зміни. */
async function rowOfB(app: App, description: string) {
  const { runtime, claims } = app.runtimeB
  const own = await runtime.read(claims, { object: OBJECT, limit: 50 })
  const row = own.rows.find((r) => r.description === description)
  if (row === undefined) throw new Error(`B has no row "${description}"`)
  return { id: String(row.ref), version: Number(row.version) }
}

/** Картка рядка в чистому контексті B: SSR, гідратація, значення в редакторі. */
async function openCard(
  app: App,
  browser: import("@playwright/test").Browser,
  id: string,
  expected: string
) {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  const page = await context.newPage()
  await recordCardFrames(page, "description")
  const log = watchDataFn(page, app)
  await page.goto(`${app.origin}/clients/${id}`)
  await page.waitForSelector("html[data-hydrated]")
  await expect(editor(page, "description")).toHaveValue(expected)
  return { context, page, log }
}

test.describe("scenario 4: awaited save of a header field", () => {
  test("no frame between the click and the response shows the old value", async ({
    app,
    browser,
  }) => {
    const OLD = "B-only 2"
    const NEW = "B-only 2 saved"
    const { id } = await rowOfB(app, OLD)
    const { context, page, log } = await openCard(app, browser, id, OLD)
    try {
      await editor(page, "description").fill(NEW)
      const save = page.getByRole("button", { name: SAVE })
      await expect(save).toBeEnabled()
      // Мітка — після кадру з правкою: інакше «до кліку» ще показує старе
      await expect
        .poll(async () => (await cardFrames(page)).at(-1)?.value)
        .toBe(NEW)
      await log.flush()
      const sent = log.calls.length
      const before = (await cardFrames(page)).length
      await save.click()
      await expect
        .poll(async () => (await cardFrames(page)).at(-1)?.draft)
        .toBe("idle")
      await expect
        .poll(
          async () => (
            await log.flush(),
            log.calls.slice(sent).filter((c) => c.text.includes(NEW)).length
          )
        )
        .toBeGreaterThan(0)
      // Запас кадрів: пізнє блимання старим після відповіді теж помітне
      await page.waitForTimeout(500)

      const frames = await framesSince(page, before)
      expect(frames.length).toBeGreaterThan(0)
      for (const frame of frames) {
        expect(frame.value).toBe(NEW)
        expect(frame.fieldError).toBeNull()
        expect(frame.server).toBeNull()
      }
      expect(frames.at(-1)?.draft).toBe("idle")
      // Відповідь сервера: запис пройшов
      await log.flush()
      const writes = log.calls.slice(sent).filter((c) => !c.items.length)
      expect(
        log.calls.slice(sent).every((c) => c.result?.ok === true),
        JSON.stringify({ writes, calls: log.calls.slice(sent) })
      ).toBe(true)
      const [row] = await app.query<{ description: string }>(
        "SELECT description FROM app.client WHERE id = $1",
        [id]
      )
      expect(row?.description).toBe(NEW)
    } finally {
      await context.close()
      await app.query("UPDATE app.client SET description = $1 WHERE id = $2", [
        OLD,
        id,
      ])
    }
  })
})

test.describe("scenario 5: save conflicts with another session's change", () => {
  test("edits stay; take-server resets them in one frame", async ({
    app,
    browser,
  }) => {
    const ORIGINAL = "B-only 0"
    const EDIT = "B-only 0 local edit"
    const SERVER = "B-only 0 by other session"
    const { id, version } = await rowOfB(app, ORIGINAL)
    const { context, page, log } = await openCard(app, browser, id, ORIGINAL)
    try {
      await editor(page, "description").fill(EDIT)
      // Другий сеанс того самого суб'єкта міняє картку до збереження
      await app.runtimeB.runtime.run(app.runtimeB.claims, {
        action: "update",
        object: OBJECT,
        id,
        expectedVersion: version,
        values: { description: SERVER },
      })
      await log.flush()
      const sent = log.calls.length
      await page.getByRole("button", { name: SAVE }).click()
      await expect(page.locator("[data-region=card]")).toHaveAttribute(
        "data-draft",
        "conflict"
      )
      // Серверний рядок прочитано: поруч із правкою
      await expect(page.locator('[data-server="description"]')).toHaveText(
        SERVER
      )
      await log.flush()
      expect(
        log.calls
          .slice(sent)
          .some((c) => c.result?.error?.code === "command.conflict"),
        JSON.stringify(log.calls.slice(sent).map((c) => c.text))
      ).toBe(true)
      // Правки лишаються
      await expect(editor(page, "description")).toHaveValue(EDIT)
      // Кадр записується з відставанням на один rAF: чекаємо його, а не читаємо одразу
      await expect
        .poll(async () => (await cardFrames(page)).at(-1))
        .toEqual({
          value: EDIT,
          server: SERVER,
          draft: "conflict",
          fieldError: null,
        })

      const take = page.getByRole("button", { name: TAKE_SERVER })
      await expect(take).toBeEnabled()
      await take.click()
      const before = (await cardFrames(page)).length
      await page.getByRole("button", { name: "Discard", exact: true }).click()
      await expect(editor(page, "description")).toHaveValue(SERVER)
      await page.waitForTimeout(500)

      // Одним кадром: від кадру конфлікту одразу до скинутого стану
      const frames = await framesSince(page, before)
      expect(frames).toEqual([
        { value: EDIT, server: SERVER, draft: "conflict", fieldError: null },
        { value: SERVER, server: null, draft: "idle", fieldError: null },
      ])
      // Скидання не пише: серверне значення в базі не змінилося
      const [row] = await app.query<{ description: string }>(
        "SELECT description FROM app.client WHERE id = $1",
        [id]
      )
      expect(row?.description).toBe(SERVER)
    } finally {
      await context.close()
      await app.query("UPDATE app.client SET description = $1 WHERE id = $2", [
        ORIGINAL,
        id,
      ])
    }
  })
})

// Сценарій 6. Редактор картки кличе той самий кодек T0, що й сервер, тож з UI
// не ввести значення, яке відкидає лише сервер: `Ref` вибирають із наявних
// рядків, а `code`/`description` кодек відсікає ще до запиту. Тому в запиті
// збереження `page.route` підміняє `country` на неіснуючий UUID, а відмову дає
// справжнє зовнішнє обмеження бази. Що підміна справді подіяла, доводить
// відповідь у журналі: `command.invalid` з `path: "country_id"` — колонка
// проводу поля `country` (позитивний контроль).
test.describe("scenario 6: server refusal command.invalid with a path", () => {
  test("edits stay, the refusal stands at its field, no extra requests", async ({
    app,
    browser,
  }) => {
    const OLD = "B-only 2"
    const EDIT = "B-only 2 refused"
    const { id } = await rowOfB(app, OLD)
    const { context, page, log } = await openCard(app, browser, id, OLD)
    try {
      const rewritten = await refuseCountryWrite(page, app)
      await editor(page, "description").fill(EDIT)
      await expect
        .poll(async () => (await cardFrames(page)).at(-1)?.value)
        .toBe(EDIT)
      await log.flush()
      const sent = log.calls.length
      const before = (await cardFrames(page)).length
      await page.getByRole("button", { name: SAVE }).click()
      await expect
        .poll(async () => (await cardFrames(page)).at(-1)?.draft)
        .toBe("failed")
      const refused = page.locator(
        "[data-field-slot=country] [data-field-error]"
      )
      await expect(refused).toHaveAttribute(
        "data-field-error",
        "command.invalid"
      )
      await expect(refused).toBeVisible()
      await page.waitForTimeout(500)

      // Позитивний контроль: підміна дійшла, сервер відмовив саме за `country`
      await log.flush()
      const calls = log.calls.slice(sent)
      expect(rewritten()).toBe(1)
      expect(calls).toHaveLength(1)
      const refusal = (
        decodeResponse(calls[0]!.text) as {
          result: { ok: boolean; error?: { code: string; path?: string } }
        }
      ).result
      expect(refusal.ok).toBe(false)
      expect(refusal.error).toMatchObject({
        code: "command.invalid",
        path: "country_id",
      })

      // Правки лишаються в кожному кадрі після кліку. `country` має редактор,
      // тож відмова стоїть біля нього, один раз, а смуга її не повторює
      const frames = await framesSince(page, before)
      for (const frame of frames) expect(frame).toMatchObject({ value: EDIT })
      expect(frames.at(-1)).toMatchObject({
        draft: "failed",
        fieldError: "command.invalid",
      })
      await expect(refused).toHaveCount(1)
      await expect(page.locator("[data-save-error]")).toHaveCount(0)
      await expect(editor(page, "description")).toHaveValue(EDIT)
      const [row] = await app.query<{ description: string }>(
        "SELECT description FROM app.client WHERE id = $1",
        [id]
      )
      expect(row?.description).toBe(OLD)
    } finally {
      await context.close()
      await app.query("UPDATE app.client SET description = $1 WHERE id = $2", [
        OLD,
        id,
      ])
    }
  })
})

// Вибір посилання (спека моделі інтерфейсу §5.10, UI-10а): клавіатура й миша,
// широке й вузьке вікно. `Country` — спільні рядки засіву, читає їх кожен.
test.describe("reference field of the card", () => {
  const ROW = "B-only 1"

  const countryOf = async (app: App, id: string) => {
    const [row] = await app.query<{ description: string | null }>(
      "SELECT c.description FROM app.client k LEFT JOIN app.country c ON c.id = k.country_id WHERE k.id = $1",
      [id]
    )
    return row?.description ?? null
  }

  /** «Зберегти», запис у базі й те саме значення після перезавантаження. */
  async function saveAndReload(
    app: App,
    page: Page,
    id: string,
    country: string
  ) {
    await page.getByRole("button", { name: SAVE }).click()
    await expect.poll(() => countryOf(app, id)).toBe(country)
    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    await expect(editor(page, "country")).toHaveValue(country)
  }

  /** Набір і перелік збігів; перелік не ширший за вікно. */
  async function typeCountry(page: Page, text: string) {
    await editor(page, "country").fill(text)
    const option = page.getByRole("option", { name: text, exact: true })
    await expect(option).toBeVisible()
    const box = await page.getByRole("listbox").boundingBox()
    expect(box).not.toBeNull()
    expect(box!.x).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width)
    return option
  }

  for (const [name, viewport] of [
    ["a wide window", { width: 1280, height: 720 }],
    ["a phone", { width: 390, height: 844 }],
  ] as const)
    test(`keyboard, then mouse, in ${name}`, async ({ app, browser }) => {
      const { id } = await rowOfB(app, ROW)
      const [before] = await app.query<{ country_id: string | null }>(
        "SELECT country_id FROM app.client WHERE id = $1",
        [id]
      )
      const { context, page } = await openCard(app, browser, id, ROW)
      try {
        await page.setViewportSize(viewport)
        await typeCountry(page, "Country 249")
        await page.keyboard.press("ArrowDown")
        await page.keyboard.press("Enter")
        await expect(editor(page, "country")).toHaveValue("Country 249")
        await saveAndReload(app, page, id, "Country 249")

        const option = await typeCountry(page, "Country 248")
        await option.click()
        await expect(editor(page, "country")).toHaveValue("Country 248")
        await saveAndReload(app, page, id, "Country 248")
      } finally {
        await context.close()
        await app.query("UPDATE app.client SET country_id = $1 WHERE id = $2", [
          before?.country_id ?? null,
          id,
        ])
      }
    })
})

test.describe("a new record", () => {
  /** Скільки рядків з цією назвою в базі: другий рядок — дубль. */
  const countOf = async (app: App, name: string) => {
    const [row] = await app.query<{ n: string }>(
      "SELECT count(*) AS n FROM app.client WHERE description = $1",
      [name]
    )
    return Number(row!.n)
  }

  /** Список, «Створити», порожня форма. */
  async function openNew(
    app: App,
    browser: import("@playwright/test").Browser
  ) {
    const context = await contextWithCookie(browser, app, app.users.b.cookie)
    const page = await context.newPage()
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    await page.locator('[data-action="create"]').click()
    await expect(page).toHaveURL(`${app.origin}/clients/new`)
    await expect(editor(page, "description")).toHaveValue("")
    return { context, page }
  }

  test("create a client, land on its card, see it in the list after Back", async ({
    app,
    browser,
  }) => {
    const NAME = "B-new created"
    const { context, page } = await openNew(app, browser)
    try {
      await editor(page, "description").fill(NAME)
      await page.getByRole("button", { name: SAVE }).click()
      await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
      await expect(editor(page, "description")).toHaveValue(NAME)
      // Картка бере фокус форми: `inert` сторінки, яку покидають, її не чіпає
      await expect(page.locator("[data-region=card]:focus-within")).toHaveCount(
        1
      )
      expect(await countOf(app, NAME)).toBe(1)
      await page.goBack()
      await expect(page).toHaveURL(/\/clients\/?$/)
      // Меню теж має цю назву — серед «Відкритих»
      await expect(
        page.locator("[data-region=list]").getByText(NAME)
      ).toBeVisible()
    } finally {
      await context.close()
      await app.query("DELETE FROM app.client WHERE description = $1", [NAME])
    }
  })

  // Порожнє найменування база прийняла б: відмовляє лише сервер
  test("a name typed and erased: the refusal at the field, then the name saves", async ({
    app,
    browser,
  }) => {
    const NAME = "B-new named"
    const ids = async () =>
      (await app.query<{ id: string }>("SELECT id FROM app.client")).map(
        ({ id }) => id
      )
    const before = await ids()
    const { context, page } = await openNew(app, browser)
    const log = watchDataFn(page, app)
    try {
      const name = editor(page, "description")
      const save = page.getByRole("button", { name: "Save", exact: true })
      const band = page.locator("[data-reasons]")
      await expect(
        page.locator('[data-field-slot="description"] [data-required="save"]')
      ).toBeVisible()
      await name.fill(NAME)
      await name.fill("")
      await save.click()
      await expect(band).toHaveText("Not saved. Reasons: 1")
      await expect(name).toBeFocused()
      await expect(name).toHaveAccessibleDescription(/Fill in this field\./)
      await expect(page.locator("[data-field-error]")).toHaveCount(1)
      await expect(page).toHaveURL(`${app.origin}/clients/new`)
      await log.flush()
      expect(log.calls.at(-1)?.text).toContain("fill.required")
      expect(await ids()).toHaveLength(before.length)

      await name.fill(NAME)
      await expect(band).toHaveCount(0)
      await save.click()
      await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
      await expect(name).toHaveValue(NAME)
      expect(await countOf(app, NAME)).toBe(1)
    } finally {
      await context.close()
      // Не за назвою: зламане правило лишило б рядок без неї
      await app.query("DELETE FROM app.client WHERE NOT id = ANY($1)", [before])
    }
  })

  test("the answer is lost after the write: one record, and its card opens", async ({
    app,
    browser,
  }) => {
    const NAME = "B-new lost answer"
    const { context, page } = await openNew(app, browser)
    let lost = 0
    try {
      await page.route(
        `**/_serverFn/${app.functionId("dataFn")}`,
        async (route) => {
          const body = route.request().postData()
          if (lost > 0 || body === null || !body.includes(NAME))
            return route.continue()
          lost++
          // Сервер виконав запис, а відповідь до сторінки не дійшла
          await route.fetch()
          await route.abort("connectionreset")
        }
      )
      await editor(page, "description").fill(NAME)
      await page.getByRole("button", { name: SAVE }).click()
      await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
      await expect(editor(page, "description")).toHaveValue(NAME)
      expect(lost).toBe(1)
      expect(await countOf(app, NAME)).toBe(1)
    } finally {
      await context.close()
      await app.query("DELETE FROM app.client WHERE description = $1", [NAME])
    }
  })
})

// Сторож виходу (спека моделі інтерфейсу §5.3). Порядок `popstate`, відкоту
// зупиненого «Назад» і відповіді сервера доводить лише справжній браузер.
test.describe("exit guard of the card", () => {
  const ROW = "B-only 2"

  /** Обгортка `fetch` сторінки: тримає відповіді до «Назад». */
  interface GuardProbe {
    received: boolean
    order: ("popstate" | "released")[]
    hold(): void
  }

  /** Картка, відкрита зі списку: «Назад» — перехід у межах застосунку. */
  async function cardFromList(app: App, page: Page, id: string) {
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    await page.locator(`[data-row-key="${id}"]`).click()
    await expect(page).toHaveURL(`${app.origin}/clients/${id}`)
    await expect(editor(page, "description")).toHaveValue(ROW)
  }

  /** «Назад» без очікування навігації: зупинений перехід її не завершує. */
  const goBack = (page: Page) => page.evaluate(() => window.history.back())
  const question = (page: Page) => page.getByRole("alertdialog")
  /** Знімок стану обгортки `fetch` на сторінці. */
  const probe = (page: Page) =>
    page.evaluate(() => {
      const { received, order } = (window as unknown as { __guard: GuardProbe })
        .__guard
      return { received, order }
    })
  const draft = (page: Page, state: string) =>
    expect(page.locator("[data-region=card]")).toHaveAttribute(
      "data-draft",
      state
    )

  test("save, Back, the answer lands before the rollback ends, a new edit, Back — asks", async ({
    app,
    browser,
  }) => {
    const { id } = await rowOfB(app, ROW)
    const context = await contextWithCookie(browser, app, app.users.b.cookie)
    const page = await context.newPage()
    // Відповіді `dataFn` після `hold()` чекають першого `popstate` — самого
    // «Назад»: успіх приходить, поки браузер ще відкочує перехід. `received` —
    // тіло вже прочитано, тож після `popstate` мережі не чекаємо; `order` —
    // порядок, у якому сторінка побачила події.
    await page.addInitScript(
      (path) => {
        const send = window.fetch
        let gate: Promise<void> | undefined
        const probe: GuardProbe = {
          received: false,
          order: [],
          hold() {
            gate = new Promise((open) => {
              window.addEventListener("popstate", () => {
                probe.order.push("popstate")
                open()
              })
            })
          },
        }
        ;(window as unknown as { __guard: GuardProbe }).__guard = probe
        window.fetch = async (input, init) => {
          const url = input instanceof Request ? input.url : String(input)
          // Лише запити, послані після `hold()`: читання, що вже в дорозі, за
          // відповідь збереження не рахується
          const held = gate
          const response = await send(input, init)
          if (held === undefined || !url.includes(path)) return response
          const body = await response.arrayBuffer()
          if (!probe.received) {
            probe.received = true
            void held.then(() => probe.order.push("released"))
          }
          await held
          return new Response(body, response)
        }
      },
      `/_serverFn/${app.functionId("dataFn")}`
    )
    try {
      await cardFromList(app, page, id)
      await editor(page, "description").fill(`${ROW} saved`)
      await page.evaluate(() =>
        (window as unknown as { __guard: GuardProbe }).__guard.hold()
      )
      await page.getByRole("button", { name: SAVE }).click()
      await draft(page, "saving")
      await expect.poll(async () => (await probe(page)).received).toBe(true)
      await goBack(page)
      // Збережено, а «Назад» сам не повторився
      await draft(page, "idle")
      await expect(page).toHaveURL(`${app.origin}/clients/${id}`)
      await expect(question(page)).toHaveCount(0)
      // «Назад», відповідь сервера, відкіт — саме в цьому порядку
      await expect
        .poll(async () => (await probe(page)).order)
        .toEqual(["popstate", "released", "popstate"])

      await editor(page, "description").fill(`${ROW} newer`)
      await goBack(page)
      await expect(question(page)).toBeVisible()
      await expect(page).toHaveURL(`${app.origin}/clients/${id}`)

      // `Esc` — «Лишитися»: правка й фокус на місці
      await page.keyboard.press("Escape")
      await expect(question(page)).toHaveCount(0)
      await expect(editor(page, "description")).toBeFocused()
      await expect(editor(page, "description")).toHaveValue(`${ROW} newer`)

      await goBack(page)
      await question(page)
        .getByRole("button", { name: /Leave|Вийти/ })
        .click()
      await expect(page).toHaveURL(`${app.origin}/clients`)
      await expect(page.locator("[data-region=list]")).toBeVisible()
    } finally {
      await context.close()
      await app.query("UPDATE app.client SET description = $1 WHERE id = $2", [
        ROW,
        id,
      ])
    }
  })

  // Запис історії, на якому відкрито картку, і їхня кількість: вхід має
  // стати на місце картки, а не поруч із нею.
  const entry = (page: Page) =>
    page.evaluate(() => ({
      index: (window.history.state as { __TSR_index: number }).__TSR_index,
      length: window.history.length,
    }))
  const STOPPED: [string, (page: Page) => Promise<void>][] = [
    ["Back", goBack],
    ["a link", (page) => menuLink(page, "Countries").click()],
  ]
  /** Картка з незбереженою правкою, яку покинули: питання відкрите. */
  async function asked(
    app: App,
    browser: Browser,
    move: (page: Page) => Promise<void>
  ) {
    const { id } = await rowOfB(app, ROW)
    const cookie = await freshSession(app, app.users.b)
    const context = await contextWithCookie(browser, app, cookie)
    const page = await context.newPage()
    await cardFromList(app, page, id)
    await editor(page, "description").fill(`${ROW} unsaved`)
    const card = await entry(page)
    await move(page)
    await expect(question(page)).toBeVisible()
    await expect(page).toHaveURL(`${app.origin}/clients/${id}`)
    return { context, page, card }
  }
  async function onLogin(page: Page, card: Awaited<ReturnType<typeof entry>>) {
    await expect(page).toHaveURL(/\/login$/)
    await expect(page.locator("[data-region=login]")).toBeVisible()
    await expect(question(page)).toHaveCount(0)
    expect(await entry(page)).toEqual(card)
  }

  for (const [name, move] of STOPPED)
    test(`sign-out while the question after ${name} is open waits for the answer`, async ({
      app,
      browser,
    }) => {
      const { context, page, card } = await asked(app, browser, move)
      try {
        const sent = watchSignOut(page)
        // Сторінка під питанням неактивна для миші, тож подія йде напряму
        await page.locator('[data-action="user-menu"]').dispatchEvent("click")
        await page.locator('[data-do="sign-out"]').dispatchEvent("click")
        // Пауза лише для негативної перевірки: сесія жива, доки людина не вирішила
        await page.waitForTimeout(500)
        await expect(question(page)).toBeVisible()
        expect(sent()).toBe(0)
        await question(page)
          .getByRole("button", { name: /Leave|Вийти/ })
          .click()
        await onLogin(page, card)
        expect(sent()).toBe(1)
      } finally {
        await context.close()
      }
    })

  test("a session ended from another tab goes to the login without an answer", async ({
    app,
    browser,
  }) => {
    const { context, page, card } = await asked(app, browser, goBack)
    try {
      const other = await context.newPage()
      await other.goto(`${app.origin}/`)
      await other.waitForSelector("html[data-hydrated]")
      await pressSignOut(other)
      await expect(other).toHaveURL(/\/login$/)
      await onLogin(page, card)
    } finally {
      await context.close()
    }
  })
})
