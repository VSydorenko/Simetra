// Аркуш звіту (`docs/architecture/page-hosts.md` «Аркуш звіту»): те, чого без
// справжньої розкладки не видно, — ширина колонок під час гортання, липка
// назва, контраст палітр.
import type { Page } from "@playwright/test"
import { test, expect } from "./fixtures"
import { pageScript } from "./page-script"
import { compileCss, PLATFORM } from "./theme-tailwind-css"

const PAGE = `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { NavigationProvider, ReportSheet } from "simetra/ui"

const text = (value, style) => ({ type: "text", text: value, ...(style && { style }) })
const STYLES = [undefined, "red", "green", "highlight"]
const part = (key, clients, columns) => {
  const rows = []
  const row = (id, node, groups, wide) => rows.push({
    key: id, node, level: node.length, isLeaf: node.length === 3, startsBlock: false, groups, path: [],
    // Сходинками назва рядка — одна колонка, у ній поле самого рядка.
    own: groups.length ? [groups.length - 1] : [], names: [groups.length ? [groups.length - 1] : []],
    cells: Array.from({ length: columns }, (_, c) =>
      text((wide ? "1234567890" : "") + (rows.length * 7 + c) + ".00", STYLES[(rows.length + c) % 4])),
  })
  for (let c = 0; c < clients; c++) {
    row("c" + c, [0], [text("Client " + c)])
    for (let p = 0; p < 4; p++) {
      row("c" + c + "p" + p, [0, 0], [text("Client " + c), text("Product " + p)])
      // Найдовше значення стоїть посеред звіту: його рядка довго немає в DOM.
      for (let d = 0; d < 4; d++)
        row("c" + c + "p" + p + "d" + d, [0, 0, 0], [text("Client " + c), text("Product " + p),
          { type: "missing", reason: d === 0 ? "unavailable" : "undefined" }], c === clients >> 1)
    }
  }
  row("total", [], [])
  return {
    key, name: undefined, isTable: key === "table", depth: 3, isEmpty: false, rows,
    // Однорядкова шапка нижча за смугу над старими числами.
    corner: [key === "0" ? ["Client"] : ["Client", "Product", "Document"]],
    head: [Array.from({ length: columns }, (_, i) => ({
      key: "h" + i, text: "Measure " + i, colSpan: 1, rowSpan: 1, isLeaf: true }))],
    columns: Array.from({ length: columns }, (_, i) => ({ id: "c" + i, path: [] })),
  }
}
const adapter = {
  openCard() {}, list: () => undefined, newCard: () => undefined, openReport: () => undefined, useExitGuard() {},
  leave: (proceed) => proceed(), useLeaving: () => false,
}
const root = createRoot(document.getElementById("sheet"))
window.show = (state, parts = [part("0", 100, 3), part("1", 2, 12)]) => root.render(
  createElement(NavigationProvider, { adapter },
    createElement(ReportSheet, {
      label: "Sales", about: [{ id: "period", label: "Period", value: "December" }], state, onForm() {},
      parts,
      view: { palette: "blue", layout: "steps", total: "bottom" },
      menuOf: () => [{ id: "act", label: "Act", onSelect() {} }],
    })
  )
)
window.show("ready")
window.table = () => window.show("ready", [part("table", 2, 12), part("1", 2, 3)])
window.empty = () => window.show("ready", [part("0", 2, 30),
  { ...part("1", 0, 1), title: "Empty one " + "with a long name ".repeat(6), isEmpty: true, rows: [] }, part("2", 2, 3)])
`

let script: Promise<string> | undefined

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: 720 })
  await page.setContent(
    `<!doctype html><meta name="viewport" content="width=device-width"><style>${await compileCss(PLATFORM)}</style>` +
      `<div id="sheet" style="display: flex; height: 600px"></div>`
  )
  await page.addScriptTag({ content: await (script ??= pageScript(PAGE)) })
  const area = page.locator("[data-scroll=sheet]")
  await expect(area.locator("[data-row-key]").first()).toBeVisible()
  return area
}

for (const width of [390, 1280])
  test(`the widths hold, the header goes with the rows, the names stay, no gap opens while the sheet scrolls (${width} px)`, async ({
    page,
  }) => {
    const area = await open(page, width)
    const look = () =>
      area.evaluate((node) => {
        const box = node.getBoundingClientRect()
        const tables = [...node.querySelectorAll("table")]
        const mid = box.top + box.height / 2
        const under = document.elementFromPoint(box.left + 200, mid)
        const own = under?.closest("table")
        const head = own?.tHead?.getBoundingClientRect()
        const name = under
          ?.closest("tr")
          ?.querySelector(".simetra-sheet__name")
          ?.getBoundingClientRect()
        return {
          widths: tables.map((table) => table.offsetWidth),
          onRow: under?.closest("[data-row-key]") != null,
          isHeadGone: head && head.bottom <= box.top,
          name: name && Math.round(name.left - box.left),
        }
      })
    const { widths } = await look()
    for (const part of [0.1, 0.35, 0.5, 0.75]) {
      await area.evaluate((node, to) => {
        node.scrollTop = to * node.scrollHeight
      }, part)
      // Подія прокрутки приходить наступним кадром.
      await expect
        .poll(look, { message: `at ${part}` })
        .toMatchObject({ widths, onRow: true, isHeadGone: true })
    }
    // Друга частина: назва стоїть, коли числа їдуть убік.
    await area.evaluate((node) => {
      node.scrollTop = node.scrollHeight
      node.scrollLeft = node.scrollWidth
    })
    expect(await area.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0)
    await expect
      .poll(look)
      .toMatchObject({ widths, onRow: true, isHeadGone: true, name: 0 })
  })

test("an empty part stays in sight beside a wide one; a color keeps the weight of a total", async ({
  page,
}) => {
  const area = await open(page, 700)
  await page.evaluate(() => {
    ;(window as unknown as { empty(): void }).empty()
  })
  await expect(area.locator('[data-part="1"]')).toBeVisible()
  await area.evaluate((node) => {
    node.scrollTop = 0
    node.scrollLeft = node.scrollWidth / 2
    node.querySelector('[data-part="1"]')!.scrollIntoView({ inline: "nearest" })
    node.scrollLeft = node.scrollWidth / 2
  })
  await expect(area.getByText("Empty one")).toBeInViewport({ ratio: 1 })
  await expect(area.getByText("No movements")).toBeInViewport()
  const weights = await area.evaluate((node) =>
    ["0", "1"].map((level) => [
      ...new Set(
        [
          ...node.querySelectorAll(`[data-level="${level}"] > td[data-place]`),
        ].map((cell) => getComputedStyle(cell).fontWeight)
      ),
    ])
  )
  expect(weights.map((one) => one.length)).toEqual([1, 1])
})

test("a number with a menu looks like a link under the pointer; an empty one does not", async ({
  page,
}) => {
  const area = await open(page, 1280)
  await page.evaluate(() => {
    ;(window as unknown as { table(): void }).table()
  })
  const table = area.locator('[data-part="table"]')
  const looks = (row: string, column: number) => {
    const cell = table
      .locator(`[data-row-key="${row}"] [data-place]`)
      .nth(column)
    return {
      cell,
      of: () =>
        cell.evaluate((node) => {
          const text = getComputedStyle(node.querySelector("span")!)
          return [text.textDecorationLine, text.cursor]
        }),
    }
  }
  const LINK = ["underline", "pointer"]
  const PLAIN = ["none", "auto"]
  // У DOM лише рядки біля вікна: «Разом» — аж унизу першої таблиці.
  const reach = async (row: string) => {
    const { cell } = looks(row, 1)
    await expect(async () => {
      const step = (await cell.count()) > 0 ? 0 : 300
      await area.evaluate((node, by) => void (node.scrollTop += by), step)
      expect(step).toBe(0)
    }).toPass({ intervals: [50] })
    await cell.scrollIntoViewIfNeeded()
  }
  // Рядок, підсумок групи й «Разом».
  for (const row of ["c0p0d1", "c0", "total"]) {
    const { cell, of } = looks(row, 1)
    await reach(row)
    expect(await of(), row).toEqual(PLAIN)
    await cell.hover()
    expect(await of(), row).toEqual(LINK)
  }
  await area.evaluate((node) => void (node.scrollTop = 0))
  const { cell, of } = looks("c0p0d0", 0)
  await cell.hover()
  expect(await of()).toEqual(PLAIN)
  await looks("c0", 1).cell.hover()
  await cell.hover()
  // Попереднє число вже не посилання.
  expect(await looks("c0", 1).of()).toEqual(PLAIN)
  await cell.click()
  await expect(page.getByRole("menu")).toHaveCount(0)
  await looks("c0", 1).cell.click()
  await expect(page.getByRole("menuitem", { name: "Act" })).toBeVisible()
})

test("a row that scrolls away leaves its focus to the sheet", async ({
  page,
}) => {
  const area = await open(page, 700)
  await area.locator('[data-place][tabindex="0"]').focus()
  const top = () => area.evaluate((node) => node.scrollTop)
  for (let i = 0; i < 5; i++) {
    const before = await top()
    await page.keyboard.press("PageDown")
    await expect.poll(top).toBeGreaterThan(before)
  }
  await expect(area).toBeFocused()
  // Клавіша гортає плавно: наступна стрілка — вже після зупинки.
  await area.evaluate(async (node) => {
    let [last, still] = [-1, 0]
    while (still < 5) {
      await new Promise(requestAnimationFrame)
      still = node.scrollTop === last ? still + 1 : 0
      last = node.scrollTop
    }
  })
  await page.keyboard.press("ArrowDown")
  await expect(area.locator("[data-place]:focus")).toBeInViewport()
})

for (const state of ["ready", "previous"])
  test(`the arrow keys keep the current cell in sight (${state})`, async ({
    page,
  }) => {
    const area = await open(page, 700)
    await page.evaluate((to) => {
      ;(window as unknown as { show(state: string): void }).show(to)
    }, state)
    await area.locator('[data-place][tabindex="0"]').focus()
    const seen = () =>
      page.evaluate(() => {
        const cell = document.activeElement!
        const box = cell.getBoundingClientRect()
        const at = document.elementFromPoint(
          box.left + box.width / 2,
          box.top + box.height / 2
        )
        return cell.hasAttribute("data-place") && cell.contains(at)
      })
    for (const [key, times] of [
      ["ArrowDown", 40],
      ["End", 1],
      ["ArrowUp", 38],
      ["Home", 1],
      ["ArrowDown", 40],
      ["ArrowUp", 38],
    ] as const)
      for (let i = 0; i < times; i++) {
        await page.keyboard.press(key)
        expect(await seen(), `${key} ${i + 1}`).toBe(true)
      }
  })

test("every text of every palette reads in both themes", async ({ page }) => {
  await open(page, 900)
  const worst = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    const ink = canvas.getContext("2d", { willReadFrequently: true })!
    // Колір малюємо: `oklab` і прозорість сторінка числами не віддає.
    const light = (...layers: string[]) => {
      for (const layer of layers) {
        ink.fillStyle = layer
        ink.fillRect(0, 0, 1, 1)
      }
      const [r, g, b] = [...ink.getImageData(0, 0, 1, 1).data].map((value) => {
        const part = value / 255
        return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    const sheet = document.querySelector<HTMLElement>(".simetra-sheet")!
    const found: Record<string, number> = {}
    for (const theme of ["light", "dark"])
      for (const palette of ["mixed", "blue", "green", "warm", "none"]) {
        document.documentElement.dataset.theme = theme
        sheet.dataset.palette = palette
        const ratios = [
          ...sheet.querySelectorAll<HTMLElement>("thead th, [data-place]"),
        ].flatMap((cell) =>
          [cell, ...cell.querySelectorAll("span")].map((text) => {
            const under = getComputedStyle(cell).backgroundColor
            const [a, b] = [
              light(under),
              light(under, getComputedStyle(text).color),
            ].sort((x, y) => y - x)
            return (a! + 0.05) / (b! + 0.05)
          })
        )
        found[`${theme} ${palette}`] = Math.min(...ratios)
      }
    return found
  })
  expect(Object.keys(worst)).toHaveLength(10)
  for (const [name, ratio] of Object.entries(worst))
    expect(ratio, name).toBeGreaterThanOrEqual(4.5)
})

test.describe("a finger", () => {
  test.use({ hasTouch: true, isMobile: true })
  test("a number touched is not left underlined", async ({ page }) => {
    await open(page, 390)
    const number = page.locator("[data-leaf] td[data-place]").first()
    await number.tap()
    await expect(page.getByRole("menuitem", { name: "Act" })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(number).toHaveAttribute("data-pressable")
    expect(
      await number
        .locator("span")
        .evaluate((text) => getComputedStyle(text).textDecorationLine)
    ).toBe("none")
  })

  test("a long name takes two lines of a row of the same height", async ({
    page,
  }) => {
    await open(page, 390)
    const name = page.locator("[data-leaf] [data-pinned] > span").first()
    const size = () =>
      name.evaluate((text) => {
        const row = text.closest("tr")!
        const line = parseFloat(getComputedStyle(text).lineHeight)
        return {
          row: row.offsetHeight,
          lines: Math.round(text.getBoundingClientRect().height / line),
          cut: text.scrollHeight > text.clientHeight + 1,
        }
      })
    const put = (text: string) =>
      name.evaluate((node, value) => void (node.textContent = value), text)
    await put("Issue No 00044")
    expect(await size()).toEqual({ row: 40, lines: 2, cut: false })
    await put("Goods issue number 00044 ".repeat(4))
    expect(await size()).toEqual({ row: 40, lines: 2, cut: true })
  })

  test("the names of a table leave room for the numbers; a list keeps its width", async ({
    page,
  }) => {
    await open(page, 390)
    const widths = () =>
      page.evaluate(() => {
        const [table, list] = [...document.querySelectorAll("table")]
        const of = (one: Element | undefined, at: string) =>
          one!.querySelector<HTMLElement>(at)!.getBoundingClientRect()
        return {
          table: of(table, "thead [data-pinned]").width,
          list: of(list, "thead [data-pinned]").width,
        }
      })
    await page.evaluate(() => {
      ;(window as unknown as { table(): void }).table()
      for (const name of document.querySelectorAll("[data-pinned]"))
        name.textContent = "A very long name of a product ".repeat(3)
    })
    const { table, list } = await widths()
    expect(table).toBeLessThanOrEqual(140)
    expect(list).toBeGreaterThan(140)
    // Назва й дві сходинки: відступ глибокої групи дати документа не ріже.
    expect(list).toBeLessThanOrEqual(208 + 2 * 12)
  })
})
