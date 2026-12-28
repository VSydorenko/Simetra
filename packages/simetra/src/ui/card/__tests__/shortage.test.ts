// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it } from "vitest"
import type { CommandError } from "simetra/model"
import { uk, type Translate } from "simetra/ui/model"
import { testCatalog } from "../../../data/store/testing/test-runtime"
import {
  catalogEntryRegister,
  registerColumn,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { HostStatus } from "../../primitives/host-status"
import { useShortage } from "../posting"

afterEach(cleanup)

const title = (text: string) => ({ title: { uk: text } })
const product = registerColumn("product", "product", {
  type: "String",
  ...title("Товар"),
})
const batch = registerColumn("batch", "batch", {
  type: "String",
  ...title("Серія"),
})
const quantity = registerColumn("quantity", "quantity", {
  type: "Numeric",
  ...title("Кількість"),
})

/** Смуга відмови картки для нестачі за вимірами `dimensions`. */
function said(
  dimensions: (typeof product)[],
  over: Partial<CommandError> = {},
  translate?: Translate
) {
  const register = catalogEntryRegister({
    ...title("Залишки товарів"),
    fields: [{ ...quantity, role: "resource" }],
    virtualTables: [
      {
        kind: "balance",
        parameters: ["at", "recorder", "inclusive"],
        columns: [...dimensions, quantity],
        key: dimensions.map(({ column }) => column),
      },
    ],
  })
  const refusal = {
    code: "command.rejected",
    reason: "shortage",
    fate: "not_applied",
    shortage: {
      register: { kind: "AccumulationRegister", name: "Stock" },
      resource: "quantity",
      key: { product: "Болт", batch: "А-1" },
    },
    ...over,
  } as unknown as CommandError & { fate: "not_applied" }
  function Band() {
    const shortage = useShortage(refusal, undefined)
    return createElement(HostStatus, {
      view: {
        status: "ready",
        error: undefined,
        isStale: false,
        refresh: () => {},
      } as never,
      refusal,
      refusalDetail: shortage?.detail,
      refusalDetailAlone: shortage?.alone,
    })
  }
  const { container } = render(
    createElement(
      CatalogProvider,
      { catalog: { ...testCatalog(), registers: [register] } },
      createElement(
        MessagesProvider,
        { locale: "uk", translate },
        createElement(Band)
      )
    )
  )
  return container.querySelector("[data-save-error]")?.textContent
}

const BOLT = "Бракує залишку: Товар — Болт (Залишки товарів, Кількість)."

it("нестача — одне речення замість загального тексту відмови", () => {
  expect(said([product])).toBe(BOLT)
  expect(said([product, batch])).toBe(
    "Бракує залишку: Товар — Болт, Серія — А-1 (Залишки товарів, Кількість)."
  )
  expect(said([])).toBe("Бракує залишку (Залишки товарів, Кількість).")
})

it("текст застосунку й доля запису лишаються перед реченням", () => {
  const own: Translate = (key, params) =>
    key === "outcome.rejected" && params?.reason === "shortage"
      ? "Склад порожній."
      : undefined
  expect(said([product], {}, own)).toBe(`Склад порожній. ${BOLT}`)
  expect(said([product], { fate: "unknown" } as never)).toBe(
    `${uk["outcome.fateUnknown"]} ${BOLT}`
  )
})

it("причина застосунку стоїть перед реченням, старша за translate, а доля — за неї", () => {
  const message = { uk: "Замовте товар на складі.", en: "Order more." }
  const problems = [{ code: "shortage", message }]
  const own: Translate = (key) =>
    key === "outcome.rejected" ? "Склад порожній." : undefined
  expect(said([product], { problems })).toBe(`${message.uk} ${BOLT}`)
  expect(said([product], { problems }, own)).toBe(`${message.uk} ${BOLT}`)
  expect(said([product], { problems, fate: "unknown" } as never)).toBe(
    `${uk["outcome.fateUnknown"]} ${BOLT}`
  )
})

it("невідомий регістр: лишається загальний текст", () => {
  const shortage = {
    register: { kind: "AccumulationRegister", name: "Cash" },
    resource: "amount",
    key: {},
  } as const
  expect(said([product], { shortage })).toBe(uk["outcome.rejected"])
})
