// Таблиця результату й вибір періоду (`docs/architecture/page-hosts.md`
// «Таблиця результату»): те, чого без справжньої розкладки не видно, — липка
// шапка, фокус під нею і недописана дата.
import type { Locator, Page } from "@playwright/test"
import { test, expect } from "./fixtures"
import { pageScript } from "./page-script"
import { compileCss, PLATFORM } from "./theme-tailwind-css"

const COLUMNS = 10

const PAGE = `
import { createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import { NavigationProvider, PeriodPicker, ResultTable } from "simetra/ui"

const ref = (label) => ({
  type: "ref", label, target: { object: "Catalog.Goods", key: label },
})
const column = (id, align) => ({ id, title: id, align })
const rows = Array.from({ length: 200 }, (_, i) => ({
  key: "r" + i,
  cells: Array.from({ length: ${COLUMNS} }, (_, c) => ref("c" + i + "-" + c)),
}))
const adapter = {
  openCard() {}, list: () => undefined, newCard: () => undefined, useExitGuard() {},
  leave: (proceed) => proceed(),
  useLeaving: () => false,
}
window.given = []
function Period() {
  const [value, setValue] = useState({ from: "2026-01-01", to: "2026-12-31" })
  return createElement(PeriodPicker, {
    label: "Period", value,
    onChange: (next) => { window.given.push(next); setValue(next) },
  })
}
createRoot(document.getElementById("table")).render(
  createElement(NavigationProvider, { adapter },
    createElement(ResultTable, {
      label: "Register",
      columns: Array.from({ length: ${COLUMNS} }, (_, i) => column("C" + i, "end")),
      rows, state: { type: "ready" }, height: 320,
    })
  )
)
createRoot(document.getElementById("period")).render(createElement(Period))
`

const MORE = `
import { createElement as h, useState } from "react"
import { createRoot } from "react-dom/client"
import { ResultTable, VirtualList } from "simetra/ui"

const text = (value) => ({ type: "text", text: value })
const column = (id) => ({ id, title: id, align: "start" })
createRoot(document.getElementById("paragraphs")).render(
  h(VirtualList, {
    rows: Array.from({ length: 200 }, (_, i) => ({ key: "p" + i })),
    height: 320,
    renderRow: (row) => h("p", null, row.key),
  })
)
createRoot(document.getElementById("long")).render(
  h(ResultTable, {
    label: "Long number",
    columns: ["x", "y"].map((id) => ({ ...column(id), align: "end" })),
    rows: [{ key: "r", cells: ["5", "12345678901234567890.123456789"].map(text) }],
    state: { type: "ready" }, height: 200,
  })
)
function Pages() {
  const [page, setPage] = useState(1)
  return h(ResultTable, {
    label: "Pages", columns: [column("n")],
    rows: Array.from({ length: 50 }, (_, i) => ({
      key: page + "-" + i, cells: [text(page + "-" + i)],
    })),
    state: { type: "ready" }, height: 200,
    paging: {
      hasPrevious: page > 1, hasNext: true, atLimit: false,
      onPrevious: () => setPage(page - 1), onNext: () => setPage(page + 1),
    },
  })
}
createRoot(document.getElementById("pages")).render(h(Pages))
`

let script: Promise<string> | undefined

async function open(page: Page, width: number): Promise<Locator> {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.setContent(
    `<style>${await compileCss(PLATFORM)}</style>` +
      `<div id="table" style="width: ${width}px"></div><div id="period"></div>`
  )
  await page.addScriptTag({ content: await (script ??= pageScript(PAGE)) })
  const scroll = page.locator("#table [data-scroll=list]")
  await expect(scroll.locator("[data-row-key]").first()).toBeVisible()
  return scroll
}

/** Прокрутка до кінця по обох осях; повертає те, куди справді дійшло. */
const scrollToEnd = async (scroll: Locator) => {
  await scroll.evaluate((node) => {
    node.scrollLeft = node.scrollWidth
    node.scrollTop = node.scrollHeight
  })
  await expect.poll(() => scroll.locator("[data-row-key=r199]").count()).toBe(1)
  return scroll.evaluate((node) => ({
    left: node.scrollLeft,
    top: node.scrollTop,
  }))
}

/** Комірки шапки й першого рядка, який видно цілком, відносно області. */
const layout = (scroll: Locator) =>
  scroll.evaluate((node) => {
    const box = node.getBoundingClientRect()
    const place = (e: Element) => {
      const r = e.getBoundingClientRect()
      const at = document.elementFromPoint(
        r.left + r.width / 2,
        r.top + r.height / 2
      )
      return {
        left: Math.round(r.left - box.left),
        right: Math.round(r.right - box.left),
        top: Math.round(r.top - box.top),
        bottom: Math.round(r.bottom - box.top),
        // Прямокутник не каже, що намальовано поверх.
        onTop: at !== null && e.contains(at),
      }
    }
    const head = node.querySelector(".simetra-result__head")!
    const headBottom = head.getBoundingClientRect().bottom
    const row = [...node.querySelectorAll("[data-row-key]")].find(
      (slot) => slot.getBoundingClientRect().top > headBottom - 0.5
    )!
    return {
      width: node.clientWidth,
      head: [...head.children].map(place),
      row: [...row.querySelectorAll("[role=gridcell]")].map(place),
    }
  })

test("the header stays while the rows scroll under it", async ({ page }) => {
  const scroll = await open(page, 900)
  const before = await layout(scroll)
  const { left, top } = await scrollToEnd(scroll)
  expect(left).toBeGreaterThan(0)
  expect(top).toBeGreaterThan(0)
  const after = await layout(scroll)
  for (const line of ["head", "row"] as const) {
    // Комірка їде рівно на прокрутку, а крайню видно цілком.
    expect(after[line][0]!.left).toBe(before[line][0]!.left - left)
    const last = after[line].at(-1)!
    expect(last.right).toBeLessThanOrEqual(after.width)
    expect(last.onTop).toBe(true)
  }
  const head = after.head[0]!
  expect(head.top).toBe(0)
  expect(head.bottom).toBeGreaterThan(20)
  // Між шапкою й першим цілим рядком — не більше за рядок, що під неї заходить.
  expect(after.row[0]!.top - head.bottom).toBeLessThan(
    after.row[0]!.bottom - after.row[0]!.top
  )
  // Шапка й дані однієї колонки стоять одна під одною.
  expect(after.head.map((c) => c.left)).toEqual(after.row.map((c) => c.left))
})

/** Чи видно елемент із фокусом цілком, а не під шапкою. */
const focusSeen = (scroll: Locator) =>
  scroll.evaluate((node) => {
    const active = document.activeElement!
    const r = active.getBoundingClientRect()
    const head = node.querySelector(".simetra-result__head")!
    const inside = (x: number, y: number) => {
      const at = document.elementFromPoint(x, y)
      return at !== null && active.contains(at)
    }
    return {
      text: active.textContent,
      corners: [
        inside(r.left + 1, r.top + r.height / 2),
        inside(r.right - 1, r.top + r.height / 2),
        inside(r.left + r.width / 2, r.top + r.height / 2),
      ],
      underHead: r.top < head.getBoundingClientRect().bottom - 0.5,
    }
  })
const SEEN = { corners: [true, true, true], underHead: false }

test("a focused button is not left under the header", async ({ page }) => {
  const scroll = await open(page, 900)
  await scrollToEnd(scroll)
  await scroll.locator("[data-row-key=r199] button").last().focus()
  // Угору через кілька рядків: кожна кнопка вертає і вбік, і під шапку.
  const presses = COLUMNS * 12
  const seen = new Set<string | null>()
  for (let i = 0; i < presses; i++) {
    await page.keyboard.press("Shift+Tab")
    const state = await focusSeen(scroll)
    seen.add(state.text)
    expect(state, `press ${i + 1}`).toMatchObject(SEEN)
  }
  expect(seen.size).toBe(presses)
  // І вниз.
  for (let i = 0; i < COLUMNS; i++) {
    await page.keyboard.press("Tab")
    expect(await focusSeen(scroll), `tab ${i + 1}`).toMatchObject(SEEN)
  }
})

test("the arrow keys scroll the table from its own Tab stop", async ({
  page,
}) => {
  const scroll = await open(page, 900)
  await scroll.focus()
  await page.keyboard.press("ArrowDown")
  await expect
    .poll(() => scroll.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0)
})

test("a half-typed date is refused, an emptied one opens the bound", async ({
  page,
}) => {
  await open(page, 900)
  const input = page.locator("#period .simetra-date input").first()
  const given = () =>
    page.evaluate(() => (window as unknown as { given: unknown[] }).given)
  await input.focus()
  await page.keyboard.press("End")
  await page.keyboard.press("Backspace")
  await page.keyboard.press("Backspace")
  await expect(input).toHaveValue(/^\d{4}-\d\d-$/)
  await input.blur()
  expect(await given()).toEqual([])
  await expect(page.locator("#period")).toContainText("not finished")

  await input.focus()
  await page.keyboard.press("ControlOrMeta+a")
  await page.keyboard.press("Backspace")
  await input.blur()
  expect(await given()).toEqual([{ from: null, to: "2026-12-31" }])
})

test("margins, a long number and pages", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.setContent(
    `<style>${await compileCss(PLATFORM)}</style><div id="paragraphs"></div>` +
      `<div id="long" style="width: 300px"></div><div id="pages"></div>`
  )
  await page.addScriptTag({ content: await pageScript(MORE) })

  // Зовнішній відступ вмісту рядка не сміє зсунути слот: лік іде за висотою.
  const paragraphs = page.locator("#paragraphs [data-scroll=list]")
  await expect(paragraphs.locator("[data-row-key=p3]")).toBeAttached()
  expect(
    await paragraphs.evaluate((node) => {
      const top = node.getBoundingClientRect().top
      return [...node.querySelectorAll("[data-row-key]")]
        .slice(0, 4)
        .map((slot) => slot.getBoundingClientRect().top - top)
    })
  ).toEqual([0, 40, 80, 120])

  // Довге число губить останні знаки, і саме там стоїть «…»: перші видно.
  const long = await page
    .locator("#long")
    .locator("[role=gridcell]")
    .last()
    .evaluate((cell) => {
      const text = cell.querySelector<HTMLElement>(".simetra-result__text")!
      const [box, own] = [cell, text].map((e) => e.getBoundingClientRect())
      return {
        cut: text.scrollWidth > text.clientWidth,
        mark: getComputedStyle(text).textOverflow,
        inside: own!.left >= box!.left && own!.right <= box!.right,
        scrolled: text.scrollLeft,
        title: text.title,
      }
    })
  expect(long).toEqual({
    ...{ cut: true, mark: "ellipsis", inside: true, scrolled: 0 },
    title: "12345678901234567890.123456789",
  })

  const pages = page.locator("#pages [data-scroll=list]")
  await pages.evaluate((node) => {
    node.scrollTop = node.scrollHeight
  })
  await expect(page.locator('#pages [data-row-key="1-49"]')).toBeAttached()
  await page.locator("#pages").getByRole("button", { name: "Next" }).click()
  await expect(page.locator('#pages [data-row-key="2-0"]')).toBeInViewport()
  expect(await pages.evaluate((node) => node.scrollTop)).toBe(0)
})
