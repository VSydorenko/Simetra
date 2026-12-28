// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it, vi } from "vitest"
import {
  useOpenRecord,
  type RegisterRecord,
  type RegisterRecordPlace,
  isRecordOf,
  recordKeyOfValues,
} from "../open-record"
import { NavigationProvider } from "../../navigation"
import { guardedNavigation, priceRow, pricesOf } from "./record.support"

afterEach(cleanup)

const PRICES = "InformationRegister.Prices"
const PRICE: RegisterRecord = { key: { goods: "a", period: "2026-12-01" } }

const hook = (given?: RegisterRecordPlace) =>
  renderHook(({ register }) => useOpenRecord(register, given), {
    initialProps: { register: PRICES },
    wrapper: ({ children }) =>
      createElement(
        NavigationProvider,
        { adapter: guardedNavigation().adapter },
        children
      ),
  })

it("без маршруту відкритий запис тримає сам екран", () => {
  const { result } = hook()
  expect(result.current.opened).toBeUndefined()
  act(() => result.current.onOpen(PRICE))
  expect(result.current.opened).toEqual(PRICE)
  act(() => result.current.onClose())
  expect(result.current.opened).toBeUndefined()
})

it("запис одного регістра в іншому не відкривається", () => {
  const { result, rerender } = hook()
  act(() => result.current.onOpen(PRICE))
  rerender({ register: "InformationRegister.Rates" })
  expect(result.current.opened).toBeUndefined()
})

it("місце, дане маршрутом, — єдине", () => {
  const given = { opened: undefined, onOpen: vi.fn(), onClose: vi.fn() }
  const { result } = hook(given)
  act(() => result.current.onOpen(PRICE))
  expect(given.onOpen).toHaveBeenCalledWith(PRICE)
  expect(result.current.opened).toBeUndefined()
})

it("рядок свого запису впізнано за миттю, а не за текстом періоду", () => {
  const row = priceRow(1, "2026-12-22", "5")
  const own = { goods: row.goods, period: "2026-12-22T00:00:00Z" }
  expect(isRecordOf(pricesOf(), own, row)).toBe(true)
  expect(
    isRecordOf(pricesOf(), { ...own, period: "2026-12-23T00:00:00Z" }, row)
  ).toBe(false)
})

it("частина ключа — не запис: без відомого виміру ключа немає", () => {
  const { goods, period } = priceRow(1, "2026-12-22", "5")
  expect(recordKeyOfValues(pricesOf(), { goods, period })).toEqual({
    goods,
    period,
  })
  expect(
    recordKeyOfValues(pricesOf(), { goods: undefined, period })
  ).toBeUndefined()
})
