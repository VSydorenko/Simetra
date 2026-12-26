// Таблиця результату й вибір періоду (`docs/architecture/page-hosts.md`
// «Таблиця результату»): те, чого без справжньої розкладки не видно, —
// закріплення, фокус під закріпленим і недописана дата.
import type { Locator, Page } from "@playwright/test"
import { test, expect } from "./fixtures"
import { pageScript } from "./page-script"
import { compileCss, PLATFORM } from "./theme-tailwind-css"

const GROUPS = 2
const COLUMNS = 8

const PAGE = `
import { createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import { NavigationProvider, PeriodPicker, ResultTable } from "simetra/ui"

const text = (value) => ({ type: "text", text: value })
const ref = (label) => ({
  type: "ref", label, target: { object: "Catalog.Goods", key: label },
})
const column = (id, align) => ({ id, title: id, align })
const rows = Array.from({ length: 200 }, (_, i) => ({
  key: "r" + i,
  groups: i % 10 === 0 ? [ref("g" + i)] : [text("parent"), ref("g" + i)],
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
      label: "Report",
      groupColumns: [column("Store", "start"), column("Item", "start")],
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
createRoot(document.getElementById("four")).render(
  h(ResultTable, {
    label: "Four groups",
    groupColumns: ["a", "b", "c", "d"].map(column),
    columns: ["x", "y", "z"].map((id) => ({ ...column(id), align: "end" })),
    rows: [{
      key: "r", groups: ["1", "2", "3", "4"].map(text),
      cells: ["5", "6", "12345678901234567890.123456789"].map(text),
    }],
    state: { type: "ready" }, height: 200,
  })
)
function Pages() {
  const [page, setPage] = useState(1)
  return h(ResultTable, {
    label: "Pages", groupColumns: [], columns: [column("n")],
    rows: Array.from({ length: 50 }, (_, i) => ({
      key: page + "-" + i, groups: [], cells: [text(page + "-" + i)],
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

test("the header and the group columns stay while the rest scrolls", async ({
  page,
}) => {
  const scroll = await open(page, 900)
  const before = await layout(scroll)
  const { left, top } = await scrollToEnd(scroll)
  expect(left).toBeGreaterThan(0)
  expect(top).toBeGreaterThan(0)
  const after = await layout(scroll)
  for (const line of ["head", "row"] as const) {
    for (let i = 0; i < GROUPS; i++) {
      expect(after[line][i]!.left).toBe(before[line][i]!.left)
      expect(after[line][i]!.onTop).toBe(true)
    }
    // Звичайна комірка їде рівно на прокрутку, а крайню видно цілком.
    expect(after[line][GROUPS]!.left).toBe(before[line][GROUPS]!.left - left)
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

test("a narrow container pins the first group column only", async ({
  page,
}) => {
  const scroll = await open(page, 600)
  const before = await layout(scroll)
  const { left } = await scrollToEnd(scroll)
  expect(left).toBeGreaterThan(0)
  const after = await layout(scroll)
  for (const line of ["head", "row"] as const) {
    expect(after[line][0]!.left).toBe(before[line][0]!.left)
    expect(after[line][0]!.onTop).toBe(true)
    expect(after[line][1]!.left).toBe(before[line][1]!.left - left)
  }
})

/** Чи видно елемент із фокусом цілком: ні під шапкою, ні під колонкою груп. */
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
      // Комірки груп теж приймають фокус: над ними самими нічого не стоїть.
      corners: [
        inside(r.left + 1, r.top + r.height / 2),
        inside(r.right - 1, r.top + r.height / 2),
        inside(r.left + r.width / 2, r.top + r.height / 2),
      ],
      underHead: r.top < head.getBoundingClientRect().bottom - 0.5,
    }
  })
const SEEN = { corners: [true, true, true], underHead: false }

for (const width of [900, 600])
  test(`a focused button is not left under what is pinned (${width} px)`, async ({
    page,
  }) => {
    const scroll = await open(page, width)
    await scrollToEnd(scroll)
    const last = scroll.locator("[data-row-key=r199] button").last()
    await last.focus()
    // Угору через кілька рядків: кожна кнопка вертає і вбік, і під шапку.
    const presses = (COLUMNS + 1) * 12
    const seen = new Set<string | null>()
    for (let i = 0; i < presses; i++) {
      await page.keyboard.press("Shift+Tab")
      const state = await focusSeen(scroll)
      seen.add(state.text)
      expect(state, `press ${i + 1}`).toMatchObject(SEEN)
    }
    expect(seen.size).toBe(presses)
    // І вниз.
    for (let i = 0; i < COLUMNS + 1; i++) {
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
  const input = page.locator("#period input[type=date]").first()
  const given = () =>
    page.evaluate(() => (window as unknown as { given: unknown[] }).given)
  const state = () =>
    input.evaluate((node: HTMLInputElement) => ({
      value: node.value,
      unfinished: node.validity.badInput,
    }))
  await input.focus()
  await page.keyboard.press("Backspace")
  // Клавіша справді дійшла: інакше «нічого не віддано» доводило б не те.
  expect(await state()).toEqual({ value: "", unfinished: true })
  await input.blur()
  expect(await given()).toEqual([])
  await expect(page.locator("#period")).toContainText("not finished")

  // Кожну частину стерто клавішами: `fill("")` у WebKit набраних частин не чіпає.
  await input.focus()
  for (const key of ["Backspace", "ArrowRight", "Backspace", "ArrowRight"])
    await page.keyboard.press(key)
  await page.keyboard.press("Backspace")
  expect(await state()).toEqual({ value: "", unfinished: false })
  await input.blur()
  expect(await given()).toEqual([{ from: null, to: "2026-12-31" }])
})

test("margins, many groups and pages", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.setContent(
    `<style>${await compileCss(PLATFORM)}</style><div id="paragraphs"></div>` +
      `<div id="four" style="width: 800px"></div><div id="pages"></div>`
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

  // Чотири закріплені колонки зайняли б усі 800 px: даних не було б видно ніде.
  const four = page.locator("#four [data-scroll=list]")
  await four.evaluate((node) => {
    node.scrollLeft = node.scrollWidth
  })
  const seen = await layout(four)
  expect(seen.row.map((cell) => cell.onTop).slice(-3)).toEqual([
    ...[true, true, true],
  ])
  expect(seen.row[0]!.left).toBe(0)

  // Довге число губить останні знаки, і саме там стоїть «…»: перші видно.
  const long = await four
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
