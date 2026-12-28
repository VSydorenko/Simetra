// Вибір періоду й слоти рядків: те, чого без справжньої розкладки не видно, —
// недописана дата і відступи вмісту рядка (`docs/architecture/page-hosts.md`).
import type { Page } from "@playwright/test"
import { test, expect } from "./fixtures"
import { pageScript } from "./page-script"
import { compileCss, PLATFORM } from "./theme-tailwind-css"

const PERIOD = `
import { createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import { PeriodPicker } from "simetra/ui"

window.given = []
function Period() {
  const [value, setValue] = useState({ from: "2026-01-01", to: "2026-12-31" })
  return createElement(PeriodPicker, {
    label: "Period", value,
    onChange: (next) => { window.given.push(next); setValue(next) },
  })
}
createRoot(document.getElementById("period")).render(createElement(Period))
`

const PARAGRAPHS = `
import { createElement as h } from "react"
import { createRoot } from "react-dom/client"
import { VirtualList } from "simetra/ui"

createRoot(document.getElementById("paragraphs")).render(
  h(VirtualList, {
    rows: Array.from({ length: 200 }, (_, i) => ({ key: "p" + i })),
    height: 320,
    renderRow: (row) => h("p", null, row.key),
  })
)
`

async function open(page: Page, id: string, script: string): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.setContent(
    `<style>${await compileCss(PLATFORM)}</style><div id="${id}"></div>`
  )
  await page.addScriptTag({ content: await pageScript(script) })
}

test("a half-typed date is refused, an emptied one opens the bound", async ({
  page,
}) => {
  await open(page, "period", PERIOD)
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

test("the margins of a row do not move its slot", async ({ page }) => {
  await open(page, "paragraphs", PARAGRAPHS)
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
})
