// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { consequenceText, en, type MessageKey } from "simetra/ui/model"
import { StateCell } from "../../list/state-cell"
import { HostStatus, type HostStatusView } from "../host-status"

afterEach(cleanup)

const ready: HostStatusView = {
  status: "ready",
  isStale: false,
  refresh: () => {},
}
const READ_ERROR = { code: "command.unavailable" } as HostStatusView["error"]
const REFUSAL = { code: "command.forbidden" } as const
const textOf = (error: Parameters<typeof consequenceText>[0]) =>
  en[consequenceText(error).key]
const STALE: HostStatusView["error"] = {
  code: "command.stale-client",
}

type Props = Parameters<typeof HostStatus>[0]

/** Обидва хости: різняться лише назвою перечитування й власними вставками. */
const HOSTS: readonly { host: string; refreshLabel: MessageKey }[] = [
  { host: "list", refreshLabel: "action.refreshList" },
  { host: "card", refreshLabel: "action.refreshCard" },
]

interface Case {
  name: string
  view: Partial<HostStatusView>
  refusal?: Props["refusal"]
  /** Хост пропонує перечитати дані. */
  changed?: true
  polite: string
  assertive: string
  actions: (refresh: MessageKey) => MessageKey[]
}

const CASES: readonly Case[] = [
  { name: "ready", view: {}, polite: "", assertive: "", actions: () => [] },
  {
    name: "loading",
    view: { status: "loading" },
    polite: en["state.loading"],
    assertive: "",
    actions: () => [],
  },
  {
    name: "refreshing",
    view: { status: "refreshing" },
    polite: en["state.refreshing"],
    assertive: "",
    actions: () => [],
  },
  {
    name: "read error",
    view: { status: "error", error: READ_ERROR },
    polite: textOf(READ_ERROR!),
    assertive: "",
    actions: () => ["action.copyCode", "action.retry"],
  },
  {
    name: "read error of a stale client",
    view: { status: "error", error: READ_ERROR, isStale: true },
    polite: en["app.updateRequired"],
    assertive: "",
    actions: () => ["action.reloadPage"],
  },
  {
    name: "a page past a value the client does not know",
    view: { status: "error", error: STALE },
    polite: textOf(STALE!),
    assertive: "",
    actions: () => ["action.copyCode", "action.reloadPage"],
  },
  {
    name: "stale client",
    view: { isStale: true },
    polite: en["app.updateRequired"],
    assertive: "",
    actions: () => ["action.reloadPage"],
  },
  {
    name: "re-reading stale client",
    view: { status: "refreshing", isStale: true },
    polite: en["app.updateRequired"],
    assertive: "",
    actions: () => ["action.reloadPage"],
  },
  {
    name: "purge of a stale client",
    view: { status: "purged", reason: "signed-out", isStale: true },
    polite: "",
    assertive: en["state.purged"],
    actions: () => ["action.reloadPage"],
  },
  {
    name: "data changed",
    view: {},
    changed: true,
    polite: "",
    assertive: "",
    actions: (refresh) => [refresh],
  },
  {
    name: "read error over changed data",
    view: { status: "error", error: READ_ERROR },
    changed: true,
    polite: textOf(READ_ERROR!),
    assertive: "",
    // «Повторити» перечитує те саме, тож другої кнопки немає
    actions: () => ["action.copyCode", "action.retry"],
  },
  {
    name: "read error of a stale client over changed data",
    view: { status: "error", error: READ_ERROR, isStale: true },
    changed: true,
    polite: en["app.updateRequired"],
    assertive: "",
    actions: () => ["action.reloadPage"],
  },
  {
    name: "refusal without a field",
    view: {},
    refusal: REFUSAL,
    polite: "",
    assertive: textOf(REFUSAL),
    actions: () => ["action.copyCode"],
  },
  {
    name: "purged",
    view: { status: "purged", reason: "signed-out" },
    changed: true,
    refusal: REFUSAL,
    polite: "",
    assertive: en["state.purged"],
    actions: () => ["action.reloadPage"],
  },
]

const region = (c: Element, name: "status" | "security") =>
  c.querySelector(`[data-status="${name}"]`)!
const labels = (c: Element) =>
  [...c.querySelectorAll("button")].map((b) => b.textContent)

describe.each(HOSTS)("HostStatus of the $host", ({ refreshLabel }) => {
  const view = (patch: Partial<HostStatusView>, rest: Partial<Props> = {}) =>
    createElement(HostStatus, { view: { ...ready, ...patch }, ...rest })
  const offer = (onClick = () => {}) => ({ label: refreshLabel, onClick })
  const propsOf = (c: Case): Partial<Props> => ({
    refusal: c.refusal,
    dataRefresh: c.changed ? offer() : undefined,
  })

  it.each(CASES)("$name: text, region and actions", (c) => {
    const { container } = render(view(c.view, propsOf(c)))
    const polite = region(container, "status")
    const assertive = region(container, "security")
    expect(polite.getAttribute("aria-live")).toBe("polite")
    expect(assertive.getAttribute("aria-live")).toBe("assertive")
    expect(polite.textContent).toBe(c.polite)
    expect(assertive.textContent).toBe(c.assertive)
    expect(labels(container)).toEqual(
      c.actions(refreshLabel).map((key) => en[key])
    )
    // Кнопки стоять поза живими регіонами
    expect(container.querySelector("[aria-live] button")).toBeNull()
  })

  // Без властивості кнопки перечитування немає, решта станів та сама
  it.each(CASES)("$name: without dataRefresh only its button is gone", (c) => {
    const { container } = render(view(c.view, { refusal: c.refusal }))
    expect(region(container, "status").textContent).toBe(c.polite)
    expect(region(container, "security").textContent).toBe(c.assertive)
    expect(labels(container)).toEqual(
      c
        .actions(refreshLabel)
        .filter((key) => key !== refreshLabel)
        .map((key) => en[key])
    )
  })

  it("keeps the two regions in the DOM through every state", () => {
    const { container, rerender } = render(view({}))
    const polite = region(container, "status")
    const assertive = region(container, "security")
    for (const c of CASES) {
      rerender(view(c.view, propsOf(c)))
      expect(region(container, "status")).toBe(polite)
      expect(region(container, "security")).toBe(assertive)
    }
  })

  it("marks the DOM contract of errors, staleness and the purge", () => {
    const { container, rerender } = render(
      view({ status: "error", error: READ_ERROR, isStale: true })
    )
    expect(
      region(container, "status").querySelector("[data-error]")
    ).toHaveProperty("dataset.error", "command.unavailable")
    expect(
      container.querySelector('[data-app="update-required"]')
    ).not.toBeNull()
    rerender(view({}, { refusal: REFUSAL }))
    expect(
      region(container, "security").querySelector("[data-save-error]")
    ).toHaveProperty("dataset.saveError", "command.forbidden")
    rerender(view({ status: "purged", reason: "signed-out" }))
    expect(region(container, "security").getAttribute("data-reason")).toBe(
      "signed-out"
    )
  })

  it("re-reads from the retry and from the refresh", () => {
    const refresh = vi.fn()
    const changed = vi.fn()
    const { container, rerender } = render(
      view({ status: "error", error: READ_ERROR, refresh })
    )
    const press = (key: MessageKey) =>
      fireEvent.click(
        [...container.querySelectorAll("button")].find(
          (b) => b.textContent === en[key]
        )!
      )
    press("action.retry")
    rerender(view({}, { dataRefresh: offer(changed) }))
    press(refreshLabel)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it("a write retry of the host leaves the refresh in place", () => {
    const { container } = render(
      view(
        {},
        {
          dataRefresh: offer(),
          actions: createElement("button", null, en["action.retry"]),
        }
      )
    )
    expect(labels(container)).toEqual([en["action.retry"], en[refreshLabel]])
  })

  it("a conflict is a question, not a failure: its band warns", () => {
    const { container, rerender } = render(view({}, { refusal: REFUSAL }))
    const tone = () =>
      region(container, "security")
        .closest(".simetra-notice")!
        .getAttribute("data-tone")
    expect(tone()).toBe("danger")
    rerender(view({}, { refusal: { code: "command.conflict" } }))
    expect(tone()).toBe("warning")
  })

  // Один рядок, два хости: відмова на картці й комірка стану в списку.
  it.each([
    ["conflict", "command.conflict", "warning"],
    ["failed", "command.forbidden", "danger"],
  ] as const)(
    "%s has one tone and one glyph in the band and in the state cell of a list",
    (state, code, tone) => {
      const seen = (node: Element) => ({
        tone: node.getAttribute("data-tone"),
        glyph: node.querySelector("svg")?.innerHTML,
      })
      const { container: card } = render(view({}, { refusal: { code } }))
      const { container: list } = render(createElement(StateCell, { state }))
      const band = seen(region(card, "security").closest(".simetra-notice")!)
      expect(band.tone).toBe(tone)
      expect(band.glyph).toBeTruthy()
      expect(seen(list.querySelector(".simetra-list__state-name")!)).toEqual(
        band
      )
    }
  )

  it("the host's tone gives the note a band; its own reasons and a purge win", () => {
    const host = { note: "note", tone: "warning" } as const
    const { container, rerender } = render(view({}, host))
    const tone = () =>
      region(container, "status")
        .closest(".simetra-notice")!
        .getAttribute("data-tone")
    expect(tone()).toBe("warning")
    rerender(view({ status: "error", error: READ_ERROR }, host))
    expect(tone()).toBe("danger")
    rerender(view({ status: "purged", reason: "signed-out" }, host))
    expect(tone()).toBeNull()
  })

  it("a stale client says neither the host's note nor its action", () => {
    const host = {
      note: "note",
      tone: "danger",
      actions: createElement("button", null, "host action"),
    } as const
    const { container } = render(view({ isStale: true }, host))
    const status = region(container, "status")
    expect(status.textContent).toBe(en["app.updateRequired"])
    expect(status.closest(".simetra-notice")!.getAttribute("data-tone")).toBe(
      "warning"
    )
    expect(labels(container)).toEqual([en["action.reloadPage"]])
  })

  it("says the host's note politely and shows its action, but not after a purge", () => {
    const host = {
      note: "note",
      actions: createElement("button", null, "host action"),
    }
    const { container, rerender } = render(view({}, host))
    expect(region(container, "status").textContent).toBe("note")
    expect(labels(container)).toEqual(["host action"])
    rerender(view({ status: "purged", reason: "signed-out" }, host))
    expect(region(container, "status").textContent).toBe("")
    expect(labels(container)).toEqual([en["action.reloadPage"]])
  })
})
