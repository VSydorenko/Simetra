import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { ROW_HEIGHT, TABLE_HEAD_HEIGHT } from "../list/geometry"
import { contrast, themeColors } from "./theme-colors"

/*
 * Межа гарантії: `var(--…)` читається з тексту джерел `src/ui`, тож ловить
 * випадкову друкарську помилку чи забутий токен, а не ім'я, складене з частин.
 */

const UI = join(import.meta.dirname, "..")
const read = (file: string) =>
  readFileSync(join(UI, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")

/*
 * Змінні, які під час роботи ставить не тема, а Base UI на своїх елементах.
 * Джерело — `SelectPositionerCssVars` пакета `@base-ui/react` 1.10.0.
 */
const SET_BY_BASE_UI = [
  "--available-width",
  "--available-height",
  "--anchor-width",
  "--anchor-height",
  "--transform-origin",
]
/** Змінні, які ставить на свій рядок сам `primitives/tree.ts`. */
const SET_BY_TREE = ["--tree-level"]

const theme = read("styles/theme.css")
const declared = new Set(
  [...theme.matchAll(/(?<=[{;]\s*)(--[\w-]+)\s*:/g)].map((m) => m[1])
)

describe("тема", () => {
  it("оголошує кожну змінну, яку читає src/ui", () => {
    const uses = (readdirSync(UI, { recursive: true }) as string[])
      .filter(
        (f) =>
          /\.(tsx?|css)$/.test(f) &&
          !f.includes("__tests__") &&
          !/\.test\./.test(f)
      )
      .flatMap((f) =>
        [...read(f).matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => ({
          file: f,
          name: m[1]!,
        }))
      )
    // Сама тема теж читає свої змінні, тож непорожність доводять відомі читачі
    // з TypeScript і зі стилів компонентів
    expect(uses).toContainEqual({
      file: "list/virtual-list.ts",
      name: "--spacing-row",
    })
    expect(uses).toContainEqual({
      file: "styles/styles.css",
      name: "--spacing-row",
    })
    expect(
      uses.filter(
        (u) =>
          !declared.has(u.name) &&
          ![...SET_BY_BASE_UI, ...SET_BY_TREE].includes(u.name)
      )
    ).toEqual([])
  })

  // Число потрібне серверу й jsdom, де висоти слота ще не прочитати.
  it("оцінка висоти рядка й шапки — висоти з теми", () => {
    // Звичайна щільність — одна з двох, які має й окрема таблиця.
    expect(/--spacing-row:\s*([^;]+);/.exec(theme)?.[1]).toBe(
      "var(--spacing-row-comfortable)"
    )
    expect(/--spacing-row-comfortable:\s*(\d+)px/.exec(theme)?.[1]).toBe(
      String(ROW_HEIGHT)
    )
    expect(/--spacing-table-head:\s*(\d+)px/.exec(theme)?.[1]).toBe(
      String(TABLE_HEAD_HEIGHT)
    )
  })

  describe.each(["light", "dark"] as const)("рядок таблиці, %s", (scheme) => {
    const color = themeColors(theme, scheme)
    const token = (name: string) => color(`var(--color-${name})`)

    it.each(["row", "row-stripe", "row-hover", "row-selected"])(
      "текст на тлі «%s» читається",
      (row) => {
        for (const text of [
          ...["text", "text-secondary", "text-tertiary"],
          ...["tone-red", "tone-amber", "accent"],
        ])
          expect(
            contrast(token(text), token(row)),
            `${text} on ${row}`
          ).toBeGreaterThanOrEqual(4.5)
      }
    )

    // Між тлом наведення всього застосунку й смугою було 1,01: рядок під
    // курсором зникав.
    it("наведення на смузі видно не гірше, ніж саму смугу", () => {
      const seen = contrast(token("row-stripe"), token("row"))
      expect(seen).toBeGreaterThan(1.05)
      expect(contrast(token("row-hover"), token("row-stripe"))).toBeGreaterThan(
        1.07
      )
    })

    it("тло рядка завжди непрозоре: під закріпленою колонкою їде решта", () => {
      const set = [
        ...read("styles/styles.css").matchAll(/--color-row:\s*([^;]+);/g),
      ].map((one) => one[1]!)
      expect(set).toContain("var(--color-row-selected)")
      for (const value of ["var(--color-row)", ...set])
        expect(color(value)[3], value).toBe(1)
    })
  })

  // «Менше руху» має два входи, а CSS не дає одного правила на медіазапит і
  // атрибут разом: розбіжність двох блоків тихо лишила б рух одному з них.
  it("дає однакові токени руху за налаштуванням системи й користувача", () => {
    const system =
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(
        theme
      )?.[1]
    const user = /:root\[data-motion="reduced"\]\s*\{([^}]*)\}/.exec(theme)?.[1]
    expect(system?.trim()).toMatch(/--scale-press: 1;/)
    expect(user?.replace(/\s+/g, " ")).toBe(system?.replace(/\s+/g, " "))
  })
})
