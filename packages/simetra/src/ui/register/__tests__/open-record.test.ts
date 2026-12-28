// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import {
  useOpenRecord,
  type RegisterRecord,
  type RegisterRecordPlace,
} from "../open-record"

afterEach(cleanup)

const PRICES = "InformationRegister.Prices"
const PRICE: RegisterRecord = { key: { goods: "a", period: "2026-12-01" } }

const hook = (given?: RegisterRecordPlace) =>
  renderHook(({ register }) => useOpenRecord(register, given), {
    initialProps: { register: PRICES },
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
