// Рамка застосунку в шаблоні: меню вже в HTML сервера, висувне меню телефона,
// вихід із незбереженою правкою, одна прокрутка. Лише те, чого jsdom не
// доводить: справжній натиск, фокус, `inert` і розкладка.
import type { Browser, Page } from "@playwright/test"
import {
  pressSignOut,
  contextWithCookie,
  freshSession,
  holdDataFn,
  menuLink,
  watchSignOut,
} from "./browser"
import { expect, test, type App } from "./fixtures"

const DESKTOP = { width: 1280, height: 800 }
const PHONE = { width: 390, height: 844 }

const menu = (page: Page) => page.locator("[data-region=frame-menu]")
const menuButton = (page: Page) => page.locator('[data-action="menu"]')

// A не має ролі складу: накладних він не читає
async function opened(
  app: App,
  browser: Browser,
  path: string,
  viewport = DESKTOP,
  cookie = app.users.a.cookie
) {
  const context = await contextWithCookie(browser, app, cookie)
  const page = await context.newPage()
  await page.setViewportSize(viewport)
  await page.goto(app.origin + path)
  await page.waitForSelector("html[data-hydrated]")
  return { context, page }
}

for (const path of ["/", "/clients"])
  test(`a reload of ${path}: the menu of the server HTML is the menu after hydration`, async ({
    app,
    browser,
  }) => {
    const { context, page } = await opened(app, browser, path)
    try {
      const response = await page.reload()
      await page.waitForSelector("html[data-hydrated]")
      const raw = await page.evaluate(
        (html) =>
          new DOMParser()
            .parseFromString(html, "text/html")
            .querySelector("[data-region=frame-menu]")?.outerHTML,
        await response!.text()
      )
      expect(raw).toContain('data-object="Catalog.Client"')
      expect(raw).not.toContain('data-object="Document.GoodsReceipt"')
      expect(raw).toContain("User A")
      const now = () => menu(page).evaluate((node) => node.outerHTML)
      expect(await now()).toBe(raw)
      // І після звірки прав, яку клієнт робить за гідратацією
      await page.waitForLoadState("networkidle")
      expect(await now()).toBe(raw)
    } finally {
      await context.close()
    }
  })

// Закрита вкладка картки теж `inert`, але меню до неї не причетне
const inert = (page: Page) => page.locator("[inert]:not([role=tabpanel])")

async function openMenu(page: Page) {
  await menuButton(page).click()
  await expect(menu(page)).toBeVisible()
  await expect(menu(page).locator(":focus")).toHaveCount(1)
  expect(await inert(page).count()).toBeGreaterThan(0)
}

async function expectClosed(page: Page) {
  await expect(menu(page)).toBeHidden()
  await expect(inert(page)).toHaveCount(0)
}

const sideways = (page: Page) =>
  page.evaluate(() => {
    const root = document.documentElement
    return root.scrollWidth - root.clientWidth
  })

test("the collapsed menu and the theme stay after a reload, already in the server HTML; a phone shows the whole one", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/clients")
  try {
    const width = () => menu(page).evaluate((node) => node.clientWidth)
    const wide = await width()
    const userMenu = page.locator('[data-action="user-menu"]')
    await userMenu.click()
    await page.locator('[role=menuitemradio][data-value="dark"]').click()
    const ground = () =>
      page.evaluate(() => getComputedStyle(document.body).colorScheme)
    expect(await ground()).toBe("dark")
    await page.keyboard.press("Escape")
    await expect(userMenu).toBeFocused()
    await page.locator('[data-action="collapse-menu"]').click()
    expect(await width()).toBeLessThan(wide / 3)
    const response = await page.reload()
    const html = await response!.text()
    expect(html).toMatch(/<html[^>]*data-theme="dark"/)
    expect(html).toMatch(/data-region="frame-menu"[^>]*data-collapsed/)
    await page.waitForSelector("html[data-hydrated]")
    expect(await width()).toBeLessThan(wide / 3)
    expect(await sideways(page)).toBe(0)

    // Пункти, що не вміщуються, прокручує саме меню, а не документ
    await page.goto(`${app.origin}/`)
    await page.setViewportSize({ width: 1280, height: 160 })
    const over = await menu(page).evaluate((node) => {
      const nav = node.querySelector("nav")!
      const before = document.documentElement.scrollHeight
      const link = nav.querySelector("a")!
      for (let n = 0; n < 40; n++) nav.append(link.cloneNode(true))
      return {
        inside: nav.scrollHeight - nav.clientHeight,
        document: document.documentElement.scrollHeight - before,
      }
    })
    expect(over.inside).toBeGreaterThan(0)
    expect(over.document).toBe(0)
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")

    await page.setViewportSize(PHONE)
    await openMenu(page)
    expect(await width()).toBeGreaterThan(wide - 5)
    await expect(menuLink(page, "Countries")).toBeVisible()
    // Список людини закривається сам, висувне меню лишається
    await userMenu.click()
    await expect(page.getByRole("menu")).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(page.getByRole("menu")).toHaveCount(0)
    await expect(menu(page)).toBeVisible()
    await expect(userMenu).toBeFocused()
  } finally {
    await context.close()
  }
})

test("a reload of a card: the bar of the server HTML names the record, and hydration keeps it", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/clients")
  try {
    await page.locator("[data-row-key]").first().click()
    const heading = page.locator(".simetra-card__name")
    await expect(heading).not.toBeEmpty()
    const name = await heading.innerText()
    const response = await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    const raw = await page.evaluate(
      (html) =>
        new DOMParser()
          .parseFromString(html, "text/html")
          .querySelector("[data-region=frame-bar]")?.textContent,
      await response!.text()
    )
    expect(raw).toContain(name)
    expect(
      await page
        .locator("[data-region=frame-bar]")
        .evaluate((b) => b.textContent)
    ).toBe(raw)
  } finally {
    await context.close()
  }
})

test("at 390 px the menu slides in and closes by Esc, a press outside and a link", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/clients", PHONE)
  try {
    await expectClosed(page)
    expect(await sideways(page)).toBe(0)

    await openMenu(page)
    expect(await sideways(page)).toBe(0)
    await page.keyboard.press("Escape")
    await expectClosed(page)
    await expect(menuButton(page)).toBeFocused()

    // Справжній натиск миші: `inert` тла його б не пустив
    await openMenu(page)
    await page.mouse.click(PHONE.width - 10, PHONE.height / 2)
    await expectClosed(page)
    await expect(page).toHaveURL(`${app.origin}/clients`)

    await openMenu(page)
    await menuLink(page, "Countries").click()
    await expect(page).toHaveURL(`${app.origin}/countries`)
    await expectClosed(page)
    expect(await sideways(page)).toBe(0)
  } finally {
    await context.close()
  }
})

test("a phone that turns wide with the open menu leaves nothing inert", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/clients", PHONE)
  try {
    await openMenu(page)
    await page.setViewportSize(DESKTOP)
    await expect(inert(page)).toHaveCount(0)
    await expect(menu(page)).toBeVisible()
    await page.locator("[data-row-key]").first().click()
    await expect(page.locator("[data-region=card]")).toBeVisible()
    // Меню справді закрите, а не лише поруч зі сторінкою
    await page.setViewportSize(PHONE)
    await expectClosed(page)
  } finally {
    await context.close()
  }
})

test("sign-out with an unsaved edit asks first; staying keeps the session and the edit", async ({
  app,
  browser,
}) => {
  const cookie = await freshSession(app, app.users.b)
  const { context, page } = await opened(
    app,
    browser,
    "/clients",
    DESKTOP,
    cookie
  )
  try {
    const sent = watchSignOut(page)
    await page.locator("[data-row-key]").first().click()
    const field = page.locator(
      '[data-region=card] input[data-field="description"]'
    )
    await field.fill("never saved")
    const question = page.getByRole("alertdialog")

    await pressSignOut(page)
    await question.getByRole("button", { name: "Stay" }).click()
    await expect(question).toHaveCount(0)
    await expect(field).toHaveValue("never saved")
    expect(sent()).toBe(0)

    await pressSignOut(page)
    await question.getByRole("button", { name: "Leave" }).click()
    await expect(page).toHaveURL(`${app.origin}/login`)
    await expect(page.locator("[data-region=login]")).toBeVisible()
    await expect(menu(page)).toHaveCount(0)
    expect(sent()).toBe(1)
  } finally {
    await context.close()
  }
})

test("a slow move: the menu is already on the new item, the card takes no typing; «Back» returns it alive", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/clients")
  try {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(String(error)))
    await page.locator("[data-row-key]").first().click()
    const card = page.locator("[data-region=card]")
    const field = card.locator('input[data-field="description"]')
    await expect(field).toBeEditable()
    const value = await field.inputValue()
    expect(value).not.toBe("")
    // Той самий вузол: перемонтована картка мітки не має
    await field.evaluate((node) => node.setAttribute("data-probe", ""))
    const address = page.url()
    await page.waitForLoadState("networkidle")

    let release = () => {}
    const released = new Promise<void>((go) => (release = go))
    await holdDataFn(page, app, () => released)
    await field.focus()
    await menuLink(page, "Products").click()
    await expect(page).toHaveURL(`${app.origin}/products`)
    await expect(menuLink(page, "Products")).toHaveAttribute(
      "aria-current",
      "page"
    )
    await expect(menuLink(page, "Clients")).not.toHaveAttribute(
      "aria-current",
      /.*/
    )
    await expect(card.locator("[inert] [data-probe]")).toHaveCount(1)
    // Натиск у поле й набір: ні фокуса, ні літер
    const box = (await field.boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await page.keyboard.type("lost")
    await expect(field).toHaveValue(value)

    await page.goBack()
    await expect(page).toHaveURL(address)
    await expect(inert(page)).toHaveCount(0)
    await expect(card.locator("[data-probe]")).toHaveValue(value)
    await field.press("End")
    await page.keyboard.type(" kept")
    await expect(field).toHaveValue(`${value} kept`)

    release()
    await page.waitForLoadState("networkidle")
    await expect(card.locator("[data-probe]")).toHaveValue(`${value} kept`)
    expect(errors).toEqual([])
  } finally {
    await context.close()
  }
})

for (const viewport of [DESKTOP, PHONE])
  test(`a list in the frame has one scroll at ${viewport.width} px`, async ({
    app,
    browser,
  }) => {
    const { context, page } = await opened(app, browser, "/clients", viewport)
    try {
      const scrolls = () =>
        page.evaluate(() => {
          const root = document.documentElement
          return [...document.querySelectorAll<HTMLElement>("*")].flatMap(
            (node) => {
              const scrolling =
                node === root ||
                /auto|scroll/.test(getComputedStyle(node).overflowY)
              return scrolling && node.scrollHeight > node.clientHeight + 1
                ? [node.dataset.scroll ?? node.tagName]
                : []
            }
          )
        })
      await expect.poll(scrolls).toEqual(["list"])
    } finally {
      await context.close()
    }
  })

test("at 390 px a long title does not widen the page, and the application notice stays over the scrim", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/clients/new", PHONE)
  try {
    const place = page.locator('[data-region=frame-bar] [data-place="list"]')
    const here = page.locator(
      "[data-region=frame-bar] .simetra-frame-bar__here"
    )
    // Назви прикладу короткі, тож довгу ставимо самі. Спершу — назву запису:
    // дорога до списку поруч із нею лишається цілою
    const record = await here.evaluate((node) => {
      const before = node.textContent
      node.textContent = "Replace the pump in the north building before winter"
      return before
    })
    expect(await sideways(page)).toBe(0)
    expect(
      await place.evaluate((node) => node.scrollWidth - node.clientWidth)
    ).toBe(0)
    await here.evaluate((node, text) => {
      node.textContent = text
    }, record)
    await place.evaluate((node) => {
      node.textContent =
        "Requests for reimbursement of travel expenses of employees"
    })
    expect(await sideways(page)).toBe(0)
    // Місце, де людина зараз, стискається останнім
    expect(
      await here.evaluate((node) => node.scrollWidth - node.clientWidth)
    ).toBe(0)

    await page.locator("[data-frame-notice]").evaluate((node) => {
      node.innerHTML =
        '<div style="text-align:end"><button id="probe">Reload</button></div>'
      node
        .querySelector("button")!
        .addEventListener("click", () => node.setAttribute("data-pressed", ""))
    })
    await openMenu(page)
    await page.locator("#probe").click()
    await expect(page.locator("[data-frame-notice][data-pressed]")).toHaveCount(
      1
    )
  } finally {
    await context.close()
  }
})

test("at 390 px the question of «Sign out» stands over the open menu: Esc closes it alone, a press answers it", async ({
  app,
  browser,
}) => {
  const cookie = await freshSession(app, app.users.b)
  const { context, page } = await opened(
    app,
    browser,
    "/clients",
    PHONE,
    cookie
  )
  try {
    const sent = watchSignOut(page)
    await page.locator("[data-row-key]").first().click()
    const field = page.locator(
      '[data-region=card] input[data-field="description"]'
    )
    await field.fill("never saved")
    const question = page.getByRole("alertdialog")
    await openMenu(page)
    await pressSignOut(page)
    await expect(question).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(question).toHaveCount(0)
    await expect(menu(page)).toBeVisible()
    await expect(field).toHaveValue("never saved")
    expect(sent()).toBe(0)

    // Справжній натиск: під меню чи тлом він не дійшов би до кнопки
    await pressSignOut(page)
    await question.getByRole("button", { name: "Leave" }).click()
    await expect(page).toHaveURL(`${app.origin}/login`)
    expect(sent()).toBe(1)
  } finally {
    await context.close()
  }
})

test("a record window covers the bar and the menu", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/products")
  try {
    await page.locator("[data-row-key]").first().click()
    await expect(page.getByRole("dialog")).toBeVisible()
    const uncovered = await page.evaluate(() =>
      ["frame-bar", "frame-menu"].filter((region) => {
        const node = document.querySelector(`[data-region=${region}]`)!
        const box = node.getBoundingClientRect()
        const top = document.elementFromPoint(box.left + 20, box.top + 20)
        return top !== null && node.contains(top)
      })
    )
    expect(uncovered).toEqual([])
  } finally {
    await context.close()
  }
})

test("the open pages and the recent records outlive a reload; the page with an edit has a mark, and closing it asks once", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/clients")
  try {
    const region = page.locator("[data-region=frame-open]")
    const rows = region.locator("a")
    const name = async (n: number) => {
      await page.goto(`${app.origin}/clients`)
      await page.waitForSelector("html[data-hydrated]")
      await page.locator("[data-row-key]").nth(n).click()
      const heading = page.locator(".simetra-card__name")
      await expect(heading).not.toBeEmpty()
      return heading.innerText()
    }
    const first = await name(0)
    const second = await name(1)
    await expect(rows).toHaveText([first, second])
    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    await expect(rows).toHaveText([first, second])
    await expect(rows.nth(1)).toHaveAttribute("aria-current", "page")

    const field = page.locator(
      '[data-region=card] input[data-field="description"]'
    )
    await field.fill("never saved")
    await expect(rows.nth(1).locator("[data-unsaved]")).toBeVisible()
    // І в згорнутому меню: там лишаються самі іконки
    const collapse = page.locator('[data-action="collapse-menu"]')
    await collapse.click()
    const mark = await rows.nth(1).locator("[data-unsaved]").boundingBox()
    expect(mark!.width).toBeGreaterThan(4)
    expect(
      await rows
        .nth(1)
        .locator("[data-unsaved]")
        .evaluate((node) => getComputedStyle(node).clipPath)
    ).toBe("none")
    await collapse.click()
    await rows.nth(1).hover()
    await region.locator('[data-action="remove-record"]').nth(1).click()
    const question = page.getByRole("alertdialog")
    await question.getByRole("button", { name: "Leave" }).click()
    await expect(question).toHaveCount(0)
    await expect(page.locator(".simetra-card__name")).toHaveText(first)
    await expect(rows).toHaveText([first])

    await page.goto(`${app.origin}/`)
    const recent = page.locator(
      "[data-region=recent] .simetra-frame-item__text"
    )
    await expect(recent).toHaveText([first, second])
    await recent.nth(1).click()
    await expect(page.locator(".simetra-card__name")).toHaveText(second)

    // Телефон: перелік — у висувному меню, «закрити» видно без миші
    await page.setViewportSize(PHONE)
    await openMenu(page)
    await expect(rows).toHaveText([first, second])
    expect(await sideways(page)).toBe(0)
    await rows.nth(0).click()
    await expectClosed(page)
    await expect(page.locator(".simetra-card__name")).toHaveText(first)
  } finally {
    await context.close()
  }
})

test("the shown page is in view in a long list of open pages, and a finger closes one at 390 px", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.a.cookie, {
    hasTouch: true,
  })
  const page = await context.newPage()
  try {
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    const keys = await page
      .locator("[data-row-key]")
      .evaluateAll((rows) =>
        rows.slice(0, 10).map((row) => row.getAttribute("data-row-key")!)
      )
    expect(keys).toHaveLength(10)
    const region = page.locator("[data-region=frame-open]")
    /** Показаний рядок цілком у межах переліку, а документ стоїть. */
    const expectInView = async (count: number) => {
      await expect(region.locator("a")).toHaveCount(count)
      await expect
        .poll(() =>
          region.evaluate((list) => {
            const row = list.querySelector("a[aria-current]")!
            const [a, b] = [list, row].map((node) =>
              node.getBoundingClientRect()
            )
            return b!.top >= a!.top - 1 && b!.bottom <= a!.bottom + 1
          })
        )
        .toBe(true)
      expect(await page.evaluate(() => window.scrollY)).toBe(0)
    }
    for (const [n, key] of keys.entries()) {
      await page.goto(`${app.origin}/clients/${key}`)
      await page.waitForSelector("html[data-hydrated]")
      await expectInView(n + 1)
    }
    expect(
      await region.evaluate((list) => list.scrollHeight - list.clientHeight)
    ).toBeGreaterThan(0)
    // Перехід усередині застосунку: перша сторінка — вгорі переліку
    await region.locator("a").first().click()
    await expect(region.locator("a").first()).toHaveAttribute(
      "aria-current",
      "page"
    )
    await expectInView(10)

    await page.setViewportSize(PHONE)
    await openMenu(page)
    const close = region.locator('[data-action="remove-record"]').nth(1)
    const box = (await close.boundingBox())!
    // Меню ще їде, тож різниця країв має похибку дробу
    expect(Math.min(box.width, box.height)).toBeCloseTo(40, 2)
    // У край кнопки: посилання поруч дотику не перехоплює
    await close.tap({ position: { x: 2, y: box.height / 2 } })
    await expect(region.locator("a")).toHaveCount(9)
    await expect(page).toHaveURL(`${app.origin}/clients/${keys[0]!}`)
  } finally {
    await context.close()
  }
})

test("a record that is not there and one of another user say the same, with the way to the list on a wide screen", async ({
  app,
  browser,
}) => {
  const [foreign] = await app.query<{ id: string }>(
    "SELECT id FROM app.client WHERE owner_id = $1 LIMIT 1",
    [app.users.a.id]
  )
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    for (const id of [foreign!.id, crypto.randomUUID()]) {
      await page.goto(`${app.origin}/clients/${id}`)
      const card = page.locator('[data-region="card"]')
      await expect(card.locator('[data-region="card-status"]')).toHaveText(
        "This record is unavailable: it was deleted or you have no access to it"
      )
      await expect(card.locator("input")).toHaveCount(0)
      await card.getByRole("button", { name: "To list" }).click()
      await expect(page).toHaveURL(`${app.origin}/clients`)
    }
  } finally {
    await context.close()
  }
})
