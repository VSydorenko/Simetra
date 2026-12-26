// Рамка застосунку в шаблоні: меню вже в HTML сервера, висувне меню телефона,
// вихід із незбереженою правкою, одна прокрутка. Лише те, чого jsdom не
// доводить: справжній натиск, фокус, `inert` і розкладка.
import type { Browser, Page } from "@playwright/test"
import {
  pressSignOut,
  contextWithCookie,
  freshSession,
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
    // Назви прикладу короткі, тож довгу ставимо самі
    await place.evaluate((node) => {
      node.textContent =
        "Requests for reimbursement of travel expenses of employees"
    })
    expect(await sideways(page)).toBe(0)
    // Місце, де людина зараз, стискається останнім
    const here = page.locator(
      "[data-region=frame-bar] .simetra-frame-bar__here"
    )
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
