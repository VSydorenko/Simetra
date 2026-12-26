// Каскад стилів платформи поруч із Tailwind (ADR-0196): тримає його один рядок
// порядку шарів на початку стилів застосунку. З рядком порядок імпортів не
// важить; без нього кожен порядок ламає свій бік, і контроль це показує.
import { expect, test, type Page } from "@playwright/test"
import { compileCss, LAYERS, PLATFORM, TAILWIND } from "./theme-tailwind-css"

const PAGE = `
<button class="simetra-button" data-variant="secondary">Save</button>
<button class="simetra-button h-10" data-variant="secondary" id="tall">Tall</button>
<span class="bg-primary text-primary-foreground" id="primary">shadcn</span>
<span class="bg-accent" id="accent">shadcn</span>
<span style="background: var(--color-accent); color: var(--color-accent-fg)" id="base-accent">token</span>
<span style="background: var(--color-surface-hover)" id="base-hover">token</span>
<span style="background: var(--color-surface)" id="base-surface">token</span>
`

const TRANSPARENT = "rgba(0, 0, 0, 0)"

async function load(page: Page, ...entry: string[]) {
  await page.setContent(
    `<style>${await compileCss(...entry)}</style><body>${PAGE}</body>`
  )
}

const style = (page: Page, selector: string, property: string) =>
  page
    .locator(selector)
    .first()
    .evaluate(
      (node, name) => getComputedStyle(node).getPropertyValue(name),
      property
    )

const WITH_LAYERS = [
  [LAYERS, PLATFORM, TAILWIND],
  [LAYERS, TAILWIND, PLATFORM],
]

test("Tailwind's base does not reset the platform button", async ({ page }) => {
  for (const entry of WITH_LAYERS) {
    await load(page, ...entry)
    const surface = await style(page, "#base-surface", "background-color")
    expect(surface).not.toBe(TRANSPARENT)
    expect(await style(page, "button", "background-color")).toBe(surface)
    expect(await style(page, "button", "border-top-width")).toBe("1px")
    // Ціль натиску (WCAG 2.5.8)
    const box = await page.locator("button").first().boundingBox()
    expect(box!.width).toBeGreaterThanOrEqual(24)
    expect(box!.height).toBeGreaterThanOrEqual(24)
  }
  // Контроль: без рядка шарів стилі платформи першими — `base` старший
  await load(page, PLATFORM, TAILWIND)
  expect(await style(page, "button", "background-color")).toBe(TRANSPARENT)
})

test("an application utility beats a platform class", async ({ page }) => {
  for (const entry of WITH_LAYERS) {
    await load(page, ...entry)
    expect(await style(page, "#tall", "height")).toBe("40px")
  }
  // Контроль: без рядка шарів стилі платформи останніми — клас старший
  await load(page, TAILWIND, PLATFORM)
  const platform = await style(page, "button", "height")
  expect(platform).not.toBe("40px")
  expect(await style(page, "#tall", "height")).toBe(platform)
})

test("a component with shadcn names takes the base colours", async ({
  page,
}) => {
  await load(page, LAYERS, TAILWIND, PLATFORM)
  for (const [element, token, property] of [
    ["#primary", "#base-accent", "background-color"],
    ["#primary", "#base-accent", "color"],
    ["#accent", "#base-hover", "background-color"],
  ] as const) {
    const expected = await style(page, token, property)
    expect(expected).not.toBe(TRANSPARENT)
    expect(await style(page, element, property)).toBe(expected)
  }
  // Очікуване читається з тієї самої сторінки: тема Tailwind, старша за нашу,
  // звела б бренд і поверхню наведення в один колір, і збіг лишився б зеленим
  expect(await style(page, "#primary", "background-color")).not.toBe(
    await style(page, "#accent", "background-color")
  )
  // Контроль: без стилів платформи в тих самих імен значень немає
  await load(page, LAYERS, TAILWIND)
  expect(await style(page, "#primary", "background-color")).toBe(TRANSPARENT)
  expect(await style(page, "#accent", "background-color")).toBe(TRANSPARENT)
})

test("Tailwind's base moves neither the exit dialog nor the table rows", async ({
  page,
}) => {
  const measure = async (...entry: string[]) => {
    await page.setContent(
      `<!doctype html><style>${await compileCss(...entry)}</style><body>
        <table class="simetra-card__table">
          <thead><tr><th>Name</th></tr></thead>
          <tbody><tr><td>One</td></tr><tr><td>Two</td></tr></tbody>
        </table>
        <div class="simetra-dialog__backdrop"></div>
        <div class="simetra-dialog simetra-dialog--question" role="alertdialog">
          <h2 class="simetra-dialog__title">Leave without saving?</h2>
          <p class="simetra-dialog__text">Entered values go.</p>
          <div class="simetra-dialog__actions">
            <button class="simetra-button">Stay</button>
          </div>
        </div>`
    )
    return page.evaluate(() => {
      const dialog = document.querySelector(".simetra-dialog")!
      const box = dialog.getBoundingClientRect()
      const { clientWidth, clientHeight } = document.documentElement
      return {
        // Відстань центра вікна від центра екрана
        shift: [
          Math.abs(box.left + box.width / 2 - clientWidth / 2),
          Math.abs(box.top + box.height / 2 - clientHeight / 2),
        ],
        // Центр щось доводить, лише коли довкола вікна є місце
        room: Math.min(clientWidth - box.width, clientHeight - box.height),
        rows: [...document.querySelectorAll("tr")].map(
          (row) => row.getBoundingClientRect().height
        ),
      }
    })
  }
  const alone = await measure(PLATFORM)
  expect(alone.rows).toHaveLength(3)
  for (const entry of WITH_LAYERS) {
    const { shift, room, rows } = await measure(...entry)
    expect(room).toBeGreaterThan(100)
    for (const distance of shift) expect(distance).toBeLessThanOrEqual(1)
    expect(rows).toEqual(alone.rows)
  }
})
