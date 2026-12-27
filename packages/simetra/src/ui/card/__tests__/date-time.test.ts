// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { en } from "simetra/ui/model"
import type { DataRuntime } from "../../../data/runtime/runtime"
import {
  askedQuestion,
  confirmDiscard,
  pressEscape,
  settleFocus,
} from "../../__tests__/dialog.support"
import { useProcessZone } from "../../fields/__tests__/zone.support"
import { ListHost } from "../../list/list-host"
import { CardHost } from "../card-host"
import { CardWindow } from "../card-window"
import { openMoment } from "./date-time.support"

// Проєкт у Києві, процес — у Нью-Йорку: пояс середовища показав би інший день.
useProcessZone("America/New_York")

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

const NEW_YEAR_EVE = "2026-12-31T21:30:00Z"

describe("показ моменту в хостах", () => {
  it("картка: поле лише для читання, рядок табличної частини, «На сервері»", async () => {
    const o = await openMoment(CardHost, NEW_YEAR_EVE, runtimes)
    const text = (selector: string) => o.c.querySelector(selector)?.textContent
    expect(text('[data-field-slot="seen"] [data-field]')).toBe(
      "2026-12-31 23:30"
    )
    expect(
      o.c.querySelector<HTMLInputElement>('[data-section="lines"] tbody input')
        ?.value
    ).toBe("2026-12-31 23:30")
    act(
      () =>
        void fireEvent.change(o.input(), {
          target: { value: "2026-12-30 10:00" },
        })
    )
    await o.foreign({ at: "2026-12-31T22:30:00Z" })
    await o.press("action.save")
    expect(text('[data-server="at"]')).toBe("2027-01-01 00:30")
  })

  describe("список", () => {
    // jsdom не має розкладки: без висоти області віртуалізатор не малює рядків.
    beforeAll(() => {
      Object.defineProperty(HTMLElement.prototype, "clientHeight", {
        configurable: true,
        get: () => 600,
      })
    })

    it("комірка", async () => {
      const List = (props: { object: string }) =>
        createElement(ListHost, { object: props.object })
      const o = await openMoment(List, NEW_YEAR_EVE, runtimes)
      expect(
        o.c.querySelector('[data-row-key] [data-field="at"]')?.textContent
      ).toBe("2026-12-31 23:30")
    })
  })
})

describe("поле дати в картці", () => {
  const type = (o: Awaited<ReturnType<typeof openMoment>>, value: string) =>
    act(() => void fireEvent.change(o.input(), { target: { value } }))
  const PART = "2026-12-3"
  const canSave = (o: Awaited<ReturnType<typeof openMoment>>) =>
    o.button("action.save")!.getAttribute("aria-disabled") !== "true"

  it("«31 грудня, 23:30» іде моментом поясу проєкту", async () => {
    const o = await openMoment(CardHost, null, runtimes)
    type(o, "2026-12-31 23:30")
    await o.press("action.save")
    expect(o.writes()).toEqual([NEW_YEAR_EVE])
    expect(o.input().value).toBe("2026-12-31 23:30")
  })

  it("недописана дата нічого не пише; відмова переживає розмонтування поля, «Скасувати» її знімає", async () => {
    const o = await openMoment(CardHost, NEW_YEAR_EVE, runtimes)
    type(o, PART)
    expect(o.refusal()).toBe(en["value.dateUnfinished"])
    expect(o.input().value).toBe(PART)
    expect(canSave(o)).toBe(false)
    await o.press("action.save")
    expect(o.writes()).toEqual([])

    await act(() => o.events.rightsNarrowed({ hold: true }))
    await o.flush()
    expect(o.input()).toBeNull()
    await act(() => o.events.release())
    await o.flush()
    expect(o.input().value).toBe(PART)
    expect(o.refusal()).toBe(en["value.dateUnfinished"])
    expect(canSave(o)).toBe(false)

    await o.press("action.cancel")
    confirmDiscard()
    expect(o.refusal()).toBeNull()
    expect(o.input().value).toBe("2026-12-31 23:30")
    expect(o.writes()).toEqual([])
  })

  it("«Скасувати» прибирає недописане, коли поле не розмонтовували", async () => {
    const o = await openMoment(CardHost, NEW_YEAR_EVE, runtimes)
    type(o, PART)
    await o.press("action.cancel")
    confirmDiscard()
    expect(o.input().value).toBe("2026-12-31 23:30")
    expect(o.refusal()).toBeNull()
  })

  it("порожнє поле, дописане частково, вже закриває збереження решти", async () => {
    const o = await openMoment(CardHost, null, runtimes)
    const title = o.c.querySelector('input[data-field="title"]')!
    act(() => void fireEvent.change(title, { target: { value: "mine" } }))
    expect(canSave(o)).toBe(true)
    type(o, PART)
    expect(o.refusal()).toBe(en["value.dateUnfinished"])
    expect(canSave(o)).toBe(false)
  })

  it("вікно запису: Esc із фокусом у недописаній даті питає, а не закриває", async () => {
    const onClose = vi.fn()
    const Window = (props: { object: string; id: string }) =>
      createElement(CardWindow, { ...props, onClose, onOpenPage: vi.fn() })
    await openMoment(Window, null, runtimes)
    await settleFocus()
    // Вікно — портал: поле стоїть поза контейнером картки.
    const input = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input[data-field="at"]'
    )!
    act(() => input.focus())
    expect(document.activeElement).toBe(input)
    act(() => void fireEvent.change(input, { target: { value: PART } }))
    act(pressEscape)
    expect(askedQuestion()).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("неіснуючий час: причина біля поля, запису немає, текст переживає розмонтування", async () => {
    const o = await openMoment(CardHost, NEW_YEAR_EVE, runtimes)
    type(o, "2026-03-29 03:30")
    expect(o.refusal()).toBe(en["value.timeNonexistent"])
    expect(canSave(o)).toBe(false)
    await act(() => o.events.rightsNarrowed({ hold: true }))
    await o.flush()
    await act(() => o.events.release())
    await o.flush()
    expect(o.input().value).toBe("2026-03-29 03:30")
    expect(o.refusal()).toBe(en["value.timeNonexistent"])
    type(o, "2026-03-29 04:30")
    expect(o.refusal()).toBeNull()
    await o.press("action.save")
    expect(o.writes()).toEqual(["2026-03-29T01:30:00Z"])
  })

  it("дата з autotime збереженого запису обов'язкова, стерта — не пишеться", async () => {
    const o = await openMoment(CardHost, NEW_YEAR_EVE, runtimes, {
      autotime: true,
      notNull: true,
    })
    const mark = () =>
      o.c.querySelector('[data-field-slot="at"] [data-required="save"]')
    expect(mark()).not.toBeNull()
    type(o, "")
    expect(o.refusal()).not.toBeNull()
    expect(canSave(o)).toBe(false)
    expect(o.writes()).toEqual([])
  })

  it("правка іншого поля не обрізає збереженого моменту", async () => {
    const saved = "2026-07-15T10:00:07.120456Z"
    const o = await openMoment(CardHost, saved, runtimes)
    fireEvent.change(o.c.querySelector('input[data-field="title"]')!, {
      target: { value: "other" },
    })
    await o.press("action.save")
    expect(o.stored()).toMatchObject({ title: "other", at: saved })
  })

  it("«Взяти серверне», а тоді той самий час — новий момент цілим", async () => {
    const o = await openMoment(
      CardHost,
      "2026-07-15T10:00:07.120456Z",
      runtimes
    )
    type(o, "2026-08-15 13:00")
    await o.foreign({ at: "2026-07-15T10:00:07.120999Z" })
    await o.press("action.save")
    await o.press("action.takeServer")
    confirmDiscard()
    expect(o.input().value).toBe("2026-07-15 13:00:07")
    type(o, "2026-08-15 13:00")
    type(o, "2026-07-15 13:00:07")
    await o.press("action.save")
    expect(o.writes()).toEqual([
      "2026-08-15T10:00:00Z",
      "2026-07-15T10:00:07.120999Z",
    ])
  })
})
