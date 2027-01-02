import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { TableChoice } from "simetra/model"
import { tableBody } from "../list-choice"
import { LIST_LOOK, PINNED_FROM, shownLook } from "../table-look"

/** Поле без значення: у браузері воно є, а в JSON його немає. */
const unset = { stripes: undefined } as unknown as TableChoice["look"]

describe("the look a person chose", () => {
  it("a field without a value leaves the usual one", () => {
    expect(shownLook({ ...LIST_LOOK, stripes: true }, unset).stripes).toBe(true)
  })

  it.each<[string, TableChoice, TableChoice | undefined]>([
    ["nothing but an empty look", { look: {} }, undefined],
    ["nothing but a field without a value", { look: unset }, undefined],
    [
      "widths and a field without a value",
      { widths: { a: 90 }, look: unset },
      { widths: { a: 90 } },
    ],
    [
      "one field of two with a value, turned off",
      { look: { ...unset, lines: false } },
      { look: { lines: false } },
    ],
  ])("%s: the body holds only what is chosen", (_, choice, body) => {
    expect(tableBody(choice)).toStrictEqual(body)
  })
})

// Межа гарантії: текст стилів. Що запит діє на самій сторінці, каже браузер.
describe("the pinned column in the style sheet", () => {
  const styles = readFileSync(
    join(import.meta.dirname, "../../styles/styles.css"),
    "utf8"
  ).replace(/\/\*[\s\S]*?\*\//g, "")
  /** Правила верхнього рівня шару: запит контейнера — разом зі своїми. */
  const rules = styles.match(/^ {2}[.@:][^{}]*\{(?:[^{}]|\{[^{}]*\})*\}/gm)!

  it("acts only from the named width of the part of the table that is seen", () => {
    const pinned = rules.filter((rule) =>
      /__(?:grid|table(?:--entry)?)\[data-pinned\]/.test(rule)
    )
    expect(pinned).toHaveLength(2)
    for (const rule of pinned)
      expect(rule).toMatch(
        new RegExp(
          `^ {2}@container simetra-table \\(min-width: ${PINNED_FROM}px\\)`
        )
      )
    expect(PINNED_FROM).toBe(620)
  })

  it("the covered part is not in the container it asks", () => {
    const [seen, inside] = ["", " > *"].map((end) =>
      rules.find((rule) =>
        rule
          .replace(/\s+/g, " ")
          .startsWith(
            ` .simetra-list__grid${end}, .simetra-card__table-frame${end} {`
          )
      )
    )
    expect(seen).toContain("container: simetra-table / inline-size;")
    expect(seen).toContain("padding-inline-end: var(--spacing-table-cover);")
    expect(inside).toContain(
      "margin-inline-end: calc(-1 * var(--spacing-table-cover));"
    )
  })
})
