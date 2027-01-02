import { vi } from "vitest"
import { columnVariable } from "../column-width"

/**
 * jsdom розмірів не рахує: ширина клітинки шапки — зі змінної її колонки, не
 * більша за межу закріпленої, а все інше — 200 px.
 */
export const mockShownWidths = (limit: () => number = () => Infinity) =>
  vi
    .spyOn(HTMLElement.prototype, "offsetWidth", "get")
    .mockImplementation(function (this: HTMLElement) {
      const { column } = this.dataset
      const table = this.closest('[role="grid"], [role="table"]')
      const holder = table?.querySelector("colgroup") ?? table
      const written =
        column === undefined
          ? ""
          : (holder as HTMLElement | null)?.style.getPropertyValue(
              columnVariable(column)
            )
      return Math.min(Number.parseInt(written ?? "", 10) || 200, limit())
    })
