// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement, createRef } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { catalogIndex } from "simetra/model"
import {
  OBJECTS,
  key,
  org,
  S,
  task,
} from "../../../data/store/__tests__/core-support"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { installStyles } from "../../__tests__/stylesheet"
import { LIST_HEIGHT, ROW_HEIGHT } from "../geometry"
import { ListTable } from "../list-table"
import { narrowLines, tableRow, type TableRowData } from "../table-row"

beforeAll(() => {
  installStyles("simetra-virtual")
  // jsdom розмірів не рахує, а без висоти рядків не малюють.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(
    LIST_HEIGHT
  )
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(
    LIST_HEIGHT
  )
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    ...{ top: 0, bottom: ROW_HEIGHT, height: ROW_HEIGHT },
  } as DOMRect)
})
afterEach(cleanup)

// Рядок результату читання: ні стану, ні версії, ні ознак. Таблиця стоїть без
// каталогу об'єкта й без рантайму даних.
describe("таблиця над рядками без стану", () => {
  const attributeOf = (name: string) =>
    task.attributes.find((one) => one.name === name)!
  const columns = [
    { name: "title", attribute: attributeOf("title") },
    { name: "org", attribute: attributeOf("org") },
    {
      name: "stage",
      attribute: catalogEntryAttribute({
        ...{ name: "stage", column: "stage", type: "Ref" },
        maxLength: undefined,
        enumValues: [{ name: "Won", label: "won", tone: "success" }],
      }),
    },
  ]
  const row: TableRowData = {
    key: key(1),
    values: { title: "t", org: S, stage: "Won" },
    refs: { org: null },
  }

  it("показує значення, а перелік із тоном лишає в лінії", () => {
    const onOpen = vi.fn()
    const { container } = render(
      createElement(ListTable<TableRowData>, {
        grid: createRef<HTMLDivElement>(),
        labelledBy: "title",
        columns,
        lead: columns[0],
        hasEnd: false,
        titleOf: ({ name }) => name,
        order: [],
        onSort: () => {},
        status: "ready",
        contentKey: "one",
        empty: null,
        size: "fixed",
        rows: [row],
        setVisibleRange: () => {},
        renderRow: (one, index) =>
          tableRow({
            row: one,
            index,
            columns,
            lead: columns[0],
            lines: narrowLines(one.values, columns, {
              lead: columns[0],
              hasEnd: false,
            }),
            catalog: catalogIndex([task, org, ...OBJECTS.slice(2)]),
            onOpen,
          }),
      })
    )
    const cells = [
      ...container.querySelectorAll('[data-row-key] [role="gridcell"]'),
    ]
    // Клітинки стану немає ні в рядку, ні в шапці.
    expect(cells).toHaveLength(columns.length)
    expect(container.querySelectorAll('[role="columnheader"]')).toHaveLength(
      columns.length
    )
    expect(
      container.querySelector<HTMLElement>("[data-scroll] > *")!.outerHTML
    ).not.toContain("--spacing-state")
    expect(cells.map((cell) => cell.getAttribute("data-line"))).toEqual([
      "1",
      "2",
      "2",
    ])
    expect(cells[0]!.textContent).toBe("t")
    // Ціль не прийшла: ключа не видно.
    expect(cells[1]!.textContent).toBe("no access")
    expect(cells[2]!.textContent).toBe("Won")
    container.querySelector<HTMLElement>('[data-row-key] [role="row"]')!.click()
    expect(onOpen).toHaveBeenCalledWith(key(1), false)
  })
})
