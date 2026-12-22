// Тема платформи в застосунку шаблону (ADR-0196) на production-збірці: шар
// теми застосунку, висота рядка від `--spacing-row`, «менше руху», телефон і
// браузер без `light-dark()`. Суб'єкт A бачить усі рядки засіву; довідник
// `Country` читається цілком, тож далека прокрутка не чекає дочитування.
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { Browser, Locator, Page } from "@playwright/test"
import { contextWithCookie, settle, watchDataFn } from "./browser"
import { test, expect, TEMPLATE, type App } from "./fixtures"
import { decodeResponse, encodePayload } from "./serialization"
import { compileCss, PLATFORM } from "./theme-tailwind-css"

const DESKTOP = { width: 1280, height: 720 }
const PHONE = { width: 390, height: 844 }
// Далека прокрутка й щільність беруть рядки з такими номерами: вибірка, що
// менша за `MIN_ROWS`, робить тест червоним, а не проходить мимохідь
const FAR_ROW = 150
const MIN_ROWS = 200

interface Slot {
  index: number
  key: string | null
  top: number
  bottom: number
  height: string
}

/** Видима область списку: слоти, що її перетинають, відносно її верху. */
function view(scroll: Locator) {
  return scroll.evaluate((node) => {
    const box = node.getBoundingClientRect()
    const slots = [...node.querySelectorAll<HTMLElement>("[data-index]")]
      .map((slot) => {
        const rect = slot.getBoundingClientRect()
        return {
          index: Number(slot.dataset.index),
          key: slot.dataset.rowKey ?? null,
          top: rect.top - box.top,
          bottom: rect.bottom - box.top,
          height: getComputedStyle(slot).height,
        }
      })
      .filter((slot) => slot.bottom > 0.5 && slot.top < box.height - 0.5)
    return {
      scrollTop: node.scrollTop,
      total: node.scrollHeight,
      height: node.clientHeight,
      slots,
    }
  })
}

/** Рядки вкривають усю видиму область: без смуги й без слотів завантаження. */
function uncovered(seen: { slots: Slot[]; height: number }): string[] {
  const { slots, height } = seen
  if (slots.length === 0) return ["no rows"]
  const found: string[] = []
  if (slots[0]!.top > 0.5) found.push(`gap above: ${slots[0]!.top}`)
  if (slots.at(-1)!.bottom < height - 0.5)
    found.push(`gap below: ${height - slots.at(-1)!.bottom}`)
  for (const [i, slot] of slots.entries()) {
    if (slot.key === null) found.push(`loading slot at ${slot.index}`)
    if (i > 0 && Math.abs(slot.top - slots[i - 1]!.bottom) > 0.5)
      found.push(`gap before ${slot.index}`)
  }
  return found
}

const scrollTo = (scroll: Locator, top: number) =>
  scroll.evaluate((node, value) => void (node.scrollTop = value), top)

const styleOf = (target: Locator, property: string) =>
  target.evaluate(
    (node, name) => getComputedStyle(node).getPropertyValue(name),
    property
  )

const setRoot = (page: Page, name: string, value: string) =>
  page.evaluate(
    ([key, next]) =>
      document.documentElement.setAttribute(`data-${key}`, next!),
    [name, value] as const
  )

async function session(
  app: App,
  browser: Browser,
  viewport = DESKTOP,
  cookie = app.users.a.cookie
) {
  const context = await contextWithCookie(browser, app, cookie)
  const page = await context.newPage()
  await page.setViewportSize(viewport)
  return { context, page }
}

async function open(app: App, page: Page, path: string): Promise<void> {
  const log = watchDataFn(page, app)
  await page.goto(app.origin + path)
  await page.waitForSelector("html[data-hydrated]")
  // Перечитування після гідратації вже прийшло: далі рядки міняє лише тест
  await settle(page, log, 1)
}

/** Картка першого рядка списку `Client` переходом усередині застосунку. */
async function openFirstCard(page: Page): Promise<void> {
  await page.locator("[data-row-key]").first().click()
  await expect(
    page.locator('[data-region=card] input[data-field="description"]')
  ).toBeVisible()
}

const description = (page: Page) =>
  page.locator('[data-region=card] input[data-field="description"]')
const action = (page: Page, name: string) =>
  page.locator("[data-region=card-actions]").getByRole("button", { name })

test("an application theme layer restyles both themes without touching components", async ({
  app,
  browser,
}) => {
  const { context, page } = await session(app, browser)
  try {
    await open(app, page, "/countries")
    const scroll = page.locator("[data-scroll=list]")
    const slot = page.locator("[data-row-key]").first()
    await expect.poll(() => styleOf(slot, "height")).toBe("40px")
    const rows = (await view(scroll)).total / 40

    await page.addStyleTag({
      content: `:root {
        --color-accent: light-dark(rgb(1, 2, 3), rgb(4, 5, 6));
        --radius-md: 2px;
        --spacing-row: 52px;
      }`,
    })
    await expect.poll(() => styleOf(slot, "height")).toBe("52px")
    await expect.poll(async () => (await view(scroll)).total).toBe(rows * 52)

    // Кнопка з тлом акценту — на картці; стиль переживає перехід застосунку
    await page.getByRole("link", { name: "Clients" }).click()
    await openFirstCard(page)
    const save = action(page, "Save")
    await expect.poll(() => styleOf(save, "border-top-left-radius")).toBe("2px")
    for (const [theme, colour] of [
      ["light", "rgb(1, 2, 3)"],
      ["dark", "rgb(4, 5, 6)"],
    ] as const) {
      await setRoot(page, "theme", theme)
      await expect.poll(() => styleOf(save, "background-color")).toBe(colour)
    }
  } finally {
    await context.close()
  }
})

interface HydrationFrame {
  hydrated: boolean
  height: string
  /** Верх видимих рядків у вікні браузера за ключем, у порядку DOM. */
  tops: Array<[string, number]>
}

/** Записувач кадрів списку від першого кадру з рядками. */
async function recordRows(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const frames: HydrationFrame[] = []
    ;(window as unknown as { __rows: HydrationFrame[] }).__rows = frames
    const tick = () => {
      const scroll = document.querySelector("[data-scroll=list]")
      const box = scroll?.getBoundingClientRect()
      const slots = [...(scroll?.querySelectorAll("[data-row-key]") ?? [])]
      if (box !== undefined && slots.length > 0) {
        const next = {
          hydrated: document.documentElement.hasAttribute("data-hydrated"),
          height: getComputedStyle(slots[0]!).height,
          tops: slots.flatMap((slot): Array<[string, number]> => {
            const rect = slot.getBoundingClientRect()
            return rect.bottom > box.top && rect.top < box.bottom
              ? [[slot.getAttribute("data-row-key")!, rect.top]]
              : []
          }),
        }
        const last = frames[frames.length - 1]
        if (last === undefined || JSON.stringify(last) !== JSON.stringify(next))
          frames.push(next)
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

const rowFrames = (page: Page): Promise<HydrationFrame[]> =>
  page.evaluate(
    () => (window as unknown as { __rows: HydrationFrame[] }).__rows
  )

for (const { name, viewport, density, height } of [
  { name: "compact", viewport: DESKTOP, density: "compact", height: 34 },
  { name: "phone", viewport: PHONE, density: undefined, height: 48 },
]) {
  test(`${name} rows stand still through hydration, then scroll without gaps`, async ({
    app,
    browser,
  }) => {
    const { context, page } = await session(app, browser, viewport)
    try {
      const url = `${app.origin}/countries`
      if (density !== undefined) {
        // Щільність — у самому HTML сервера, тож діє з першого кадру
        await page.route(url, async (route) => {
          const response = await route.fetch()
          const body = await response.text()
          expect(body).toContain("<html")
          await route.fulfill({
            response,
            body: body.replace("<html", `<html data-density="${density}"`),
          })
        })
      }
      // Скрипти чекають, доки кадр сервера записано: інакше гідратація могла б
      // випередити перший кадр і порівнювати було б нічого
      let release = () => {}
      const released = new Promise<void>((resolve) => (release = resolve))
      await page.route("**/*.js", async (route) => {
        await released
        await route.continue()
      })
      await recordRows(page)
      const log = watchDataFn(page, app)
      await page.goto(url, { waitUntil: "commit" })
      await expect
        .poll(async () => (await rowFrames(page)).length)
        .toBeGreaterThan(0)
      // Стилі блокують малювання, тож перший кадр уже має висоту теми
      await page.waitForTimeout(300)
      release()
      await page.waitForSelector("html[data-hydrated]")
      await settle(page, log, 1)

      const frames = await rowFrames(page)
      expect(frames[0]!.hydrated).toBe(false)
      expect(frames.some((frame) => frame.hydrated)).toBe(true)
      const settled = frames.at(-1)!.tops
      const tops = new Map(settled)
      for (const frame of frames) {
        expect(frame.height).toBe(`${height}px`)
        expect(frame.tops[0]?.[0]).toBe(settled[0]?.[0])
        for (const [key, top] of frame.tops) expect(top).toBe(tops.get(key))
      }

      const scroll = page.locator("[data-scroll=list]")
      const before = await view(scroll)
      expect(before.total).toBeGreaterThanOrEqual(MIN_ROWS * height)
      const first = before.slots[0]!
      const step = 7
      await scrollTo(scroll, step)
      const moved = async () =>
        (await view(scroll)).slots.find((slot) => slot.key === first.key)?.top
      await expect.poll(moved).toBeCloseTo(first.top - step, 0)
      // Перша прокрутка вмикає прочитану висоту: пізнього стрибка немає
      await page.waitForTimeout(300)
      expect(await moved()).toBeCloseTo(first.top - step, 0)

      const far = FAR_ROW * height
      await scrollTo(scroll, far)
      await expect
        .poll(async () => (await view(scroll)).slots[0]?.index)
        .toBe(FAR_ROW)
      const seen = await view(scroll)
      // Браузер мовчки обрізає прокрутку за край
      expect(seen.scrollTop).toBe(far)
      expect(uncovered(seen)).toEqual([])
    } finally {
      await context.close()
    }
  })
}

test("a density change outside React keeps the first visible row in place", async ({
  app,
  browser,
}) => {
  const { context, page } = await session(app, browser)
  try {
    await open(app, page, "/countries")
    const scroll = page.locator("[data-scroll=list]")
    const rows = (await view(scroll)).total / 40
    expect(rows).toBeGreaterThanOrEqual(MIN_ROWS)
    await scrollTo(scroll, 100 * 40)
    await expect
      .poll(async () => (await view(scroll)).slots[0]?.index)
      .toBe(100)
    const first = (await view(scroll)).slots[0]!

    await setRoot(page, "density", "compact")
    await expect.poll(async () => (await view(scroll)).total).toBe(rows * 34)
    await expect.poll(async () => uncovered(await view(scroll))).toEqual([])
    const after = (await view(scroll)).slots[0]!
    expect(after.height).toBe("34px")
    expect(after.key).toBe(first.key)
    expect(after.top).toBeCloseTo(first.top, 0)
  } finally {
    await context.close()
  }
})

/*
 * Два `VirtualList` на одній сторінці: маршрути шаблону мають по одному
 * списку, а демо ради тесту не росте. Вхід — віртуальний модуль, який бандлить
 * `vite` шаблону з його ж `react`.
 */
const TWO_LISTS = `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { VirtualList } from "simetra/ui"

const rows = Array.from({ length: 200 }, (_, i) => ({
  key: String(i),
  state: "synced",
  values: {},
}))
for (const id of ["short", "tall"])
  createRoot(document.getElementById(id)).render(
    createElement(VirtualList, {
      rows,
      height: 200,
      setVisibleRange: () => {},
      renderRow: (row) => "row " + row.key,
    })
  )
`

interface Vite {
  build(config: object): Promise<unknown>
}

async function twoListsScript(): Promise<string> {
  const require = createRequire(join(TEMPLATE, "package.json"))
  const home = (name: string) =>
    dirname(require.resolve(`${name}/package.json`))
  const vite = (await import(
    pathToFileURL(join(home("vite"), "dist/node/index.js")).href
  )) as Vite
  const entry = "virtual:two-lists"
  const built = (await vite.build({
    configFile: false,
    root: TEMPLATE,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
    resolve: {
      alias: { react: home("react"), "react-dom": home("react-dom") },
    },
    plugins: [
      {
        name: "two-lists",
        // `lib.entry` Vite розв'язує як шлях від `root`
        resolveId: (id: string) =>
          id.endsWith(entry) ? `\0${entry}` : undefined,
        load: (id: string) => (id === `\0${entry}` ? TWO_LISTS : undefined),
      },
    ],
    build: {
      write: false,
      lib: { entry, formats: ["iife"], name: "TwoLists" },
    },
  })) as Array<{ output: Array<{ type: string; code?: string }> }>
  const chunk = built[0]?.output.find((item) => item.type === "chunk")
  if (chunk?.code === undefined) throw new Error("the entry built no script")
  return chunk.code
}

test("two lists on one page keep their own row heights", async ({ page }) => {
  await page.setContent(
    `<style>${await compileCss(PLATFORM)}</style>` +
      `<div id="short" style="--spacing-row: 30px"></div>` +
      `<div id="tall" style="--spacing-row: 56px"></div>`
  )
  await page.addScriptTag({ content: await twoListsScript() })
  for (const [id, height] of [
    ["short", 30],
    ["tall", 56],
  ] as const) {
    const scroll = page.locator(`#${id} [data-scroll=list]`)
    await expect.poll(async () => (await view(scroll)).total).toBe(200 * height)
    // Число для віртуалізатора кожен список читає зі свого слота
    await scrollTo(scroll, 100 * height)
    await expect
      .poll(async () => (await view(scroll)).slots[0]?.index)
      .toBe(100)
    const seen = await view(scroll)
    expect(seen.slots[0]?.height).toBe(`${height}px`)
    expect(uncovered(seen)).toEqual([])
  }
})

test("reduced motion drops the press scale", async ({ app, browser }) => {
  const { context, page } = await session(app, browser)
  try {
    await open(app, page, "/clients")
    await openFirstCard(page)
    // Правка вмикає «Скасувати»; кнопку відпущено поза нею, тож дії немає
    await description(page).fill("edited, never saved")
    const cancel = action(page, "Cancel")
    const press = async () => {
      await cancel.hover()
      await page.mouse.down()
      expect(await cancel.evaluate((node) => node.matches(":active"))).toBe(
        true
      )
    }
    const release = async () => {
      await page.mouse.move(0, 0)
      await page.mouse.up()
    }
    await press()
    await expect
      .poll(() => styleOf(cancel, "transform"))
      .toBe("matrix(0.97, 0, 0, 0.97, 0, 0)")
    await release()
    await expect
      .poll(() => styleOf(cancel, "transform"))
      .toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/)

    await setRoot(page, "motion", "reduced")
    await press()
    // Довше за тривалість переходу: інакше масштаб ще не встиг би початись
    await page.waitForTimeout(500)
    expect(await styleOf(cancel, "transform")).toBe("matrix(1, 0, 0, 1, 0, 0)")
    await release()
  } finally {
    await context.close()
  }
})

const sideways = (page: Page) =>
  page.evaluate(() => {
    const nodes = [
      document.documentElement,
      ...document.querySelectorAll("[data-scroll=list]"),
    ]
    return Math.max(...nodes.map((n) => n.scrollWidth - n.clientWidth))
  })

test("at 390 px nothing scrolls sideways and a refused row says so", async ({
  app,
  browser,
}) => {
  const { context, page } = await session(
    app,
    browser,
    PHONE,
    app.users.b.cookie
  )
  try {
    await open(app, page, "/clients")
    expect(await sideways(page)).toBe(0)
    const row = page.locator("[data-row-key]").first()
    const key = await row.getAttribute("data-row-key")
    await openFirstCard(page)
    expect(await sideways(page)).toBe(0)

    // Відмова без запису в базу: сервер отримує неіснуючу країну
    await page.route(
      `**/_serverFn/${app.functionId("dataFn")}`,
      async (route) => {
        const body = JSON.parse(route.request().postData() ?? "{}") as {
          t: unknown
        }
        const { data } = decodeResponse(JSON.stringify(body.t)) as {
          data: {
            request: { type: string; operation?: { values?: object } }
          }
        }
        if (data.request.type !== "run") return route.continue()
        data.request.operation!.values = {
          ...data.request.operation!.values,
          country_id: "00000000-0000-4000-8000-000000000000",
        }
        await route.continue({ postData: encodePayload(data) })
      }
    )
    await description(page).fill("refused on the phone")
    await action(page, "Save").click()
    await expect(page.locator("[data-region=card]")).toHaveAttribute(
      "data-draft",
      "failed"
    )
    expect(await sideways(page)).toBe(0)
    await page.getByRole("link", { name: "Clients" }).click()
    await page.getByRole("button", { name: "Leave" }).click()

    const failed = page.locator(`[data-row-key="${key}"]`)
    await expect(failed).toHaveAttribute("data-state", "failed")
    const state = failed.getByText("Not saved")
    await expect(state).toBeVisible()
    const box = (await state.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width)
    expect(await sideways(page)).toBe(0)
  } finally {
    await context.close()
  }
})

/** Колір тексту, рамки й тла елемента та те, що видно позаду нього. */
function paint(target: Locator) {
  return target.evaluate((node) => {
    // Прозорість — четвертий канал: `rgb(0, 0, 0)` — це чорний
    const clear = (colour: string) =>
      colour === "transparent" || /^rgba\(.*,\s*0\)$|\/\s*0\)$/.test(colour)
    const backdrop = (from: Element | null): string => {
      if (from === null) return "rgb(255, 255, 255)"
      const colour = getComputedStyle(from).backgroundColor
      return clear(colour) ? backdrop(from.parentElement) : colour
    }
    const style = getComputedStyle(node)
    const behind = backdrop(node.parentElement)
    const fill = backdrop(node)
    return {
      textSeen: !clear(style.color) && style.color !== fill,
      // Межу видно рамкою або тлом
      edgeSeen:
        style.borderTopStyle === "solid" &&
        Number.parseFloat(style.borderTopWidth) >= 1 &&
        !clear(style.borderTopColor) &&
        style.borderTopColor !== behind,
      filled: !clear(style.backgroundColor),
    }
  })
}

test("without light-dark() the screen keeps its text, borders and actions", async ({
  app,
  browser,
}) => {
  // Збірка шаблону сама знижує `light-dark()`, тож браузер без нього дістає
  // такий CSS лише від застосунку без зниження: віддаємо стилі пакета як є
  const source = await compileCss(PLATFORM)
  const broken = source.replaceAll("light-dark(", "unsupported-light-dark(")
  expect(source.split("light-dark(").length).toBeGreaterThan(1)
  for (const { css, themed } of [
    { css: source, themed: true },
    { css: broken, themed: false },
  ]) {
    const { context, page } = await session(app, browser)
    try {
      let served = 0
      await page.route(/\/assets\/styles-[^/]*\.css$/, async (route) => {
        served += 1
        await route.fulfill({ contentType: "text/css", body: css })
      })
      await open(app, page, "/clients")
      await openFirstCard(page)
      expect(served).toBeGreaterThan(0)
      const input = description(page)
      const save = action(page, "Save")
      const cancel = action(page, "Cancel")
      const old = await input.inputValue()
      await input.fill("edited, then cancelled")
      for (const target of [input, save]) {
        const seen = await paint(target)
        expect(seen.textSeen).toBe(true)
        expect(seen.edgeSeen || (themed && seen.filled)).toBe(true)
      }
      for (const target of [
        cancel,
        page.locator(".simetra-card__heading"),
        page.locator(".simetra-field__label").first(),
      ])
        expect((await paint(target)).textSeen).toBe(true)
      // Контроль: з дійсною темою первинна кнопка має тло, без неї — ні
      expect((await paint(save)).filled).toBe(themed)
      await cancel.click()
      await expect(input).toHaveValue(old)
    } finally {
      await context.close()
    }
  }
})
