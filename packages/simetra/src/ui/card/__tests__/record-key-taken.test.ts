// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it } from "vitest"
import type { CommandError } from "simetra/model"
import { uk, type Translate } from "simetra/ui/model"
import { testCatalog } from "../../../data/store/testing/test-runtime"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { HostStatus } from "../../primitives/host-status"
import { useRecordKeyTaken } from "../posting"

afterEach(cleanup)

const RATES = { kind: "InformationRegister", name: "DocRates" } as const

/** Смуга відмови картки, коли ключ запису регістра зайнято. */
function said(over: object = {}, translate?: Translate) {
  const refusal = {
    code: "command.constraint",
    kind: "unique",
    reason: "register.record-key-taken",
    fate: "not_applied",
    attributes: ["item", "period"],
    object: RATES,
    ...over,
  } as unknown as CommandError & { fate: "not_applied" }
  const base = testCatalog()
  const catalog = {
    ...base,
    objects: base.objects.map((o, i) =>
      i > 0
        ? o
        : {
            ...o,
            recordKeys: [
              {
                register: {
                  id: "00000000-0000-4000-8000-000000000301",
                  ...RATES,
                  title: { uk: "Ціни документа" },
                },
                fields: [
                  { name: "item", title: { uk: "Товар" } },
                  { name: "period", title: { uk: "Період" } },
                ],
              },
            ],
          }
    ),
  }
  function Band() {
    const taken = useRecordKeyTaken(refusal)
    return createElement(HostStatus, {
      view: {
        status: "ready",
        error: undefined,
        isStale: false,
        refresh: () => {},
      } as never,
      refusal,
      refusalDetail: taken?.detail,
      refusalDetailAlone: taken?.alone,
    })
  }
  const { container } = render(
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        MessagesProvider,
        { locale: "uk", translate },
        createElement(Band)
      )
    )
  )
  return container.querySelector("[data-save-error]")?.textContent
}

const TAKEN =
  "У регістрі вже є запис із тими самими полями: Товар, Період (Ціни документа). Змініть ці значення чи приберіть повтор у рядках документа, або скасуйте проведення документа, що зробив той запис."

it("зайнятий ключ — регістр і поля словами замість загального тексту", () => {
  expect(said()).toBe(TAKEN)
})

it("текст застосунку й доля запису лишаються перед реченням", () => {
  const own: Translate = (key, params) =>
    key === "outcome.constraint" &&
    params?.reason === "register.record-key-taken"
      ? "Таку ціну вже задано."
      : undefined
  expect(said({}, own)).toBe(`Таку ціну вже задано. ${TAKEN}`)
  expect(said({ fate: "unknown" })).toBe(
    `${uk["outcome.fateUnknown"]} ${TAKEN}`
  )
})

it("невідомий регістр чи інша причина: загальний текст", () => {
  const generic = uk["outcome.constraint"]
  expect(said({ object: { ...RATES, name: "Other" } })).toBe(generic)
  expect(said({ reason: undefined })).toBe(generic)
})
