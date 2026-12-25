// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import { en, uk } from "simetra/ui/model"
import {
  OBJECTS,
  S,
  TASK,
  isCard,
  key,
  seed,
  settle,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { documentServer } from "../../model/__tests__/document-server"
import { NavigationProvider } from "../../navigation"
import { SelectedScopeProvider } from "../../selected-scope"
import { stubDialog } from "../../__tests__/dialog-stub"
import { NewCardHost } from "../new-card-host"

// Картка нового запису в `conflict`. Рядків з екрана ще не ввести, тож ТЧ
// різниться рядком, який додав `beforeWrite`: чернетка тоді тримає її порожньою,
// і «Перенести» втратило б цю різницю так само, як і введені рядки.

stubDialog()

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
  vi.restoreAllMocks()
})

/** Документ знайдено після втраченої відповіді, а чернетка вже інша. */
async function conflicted(locale: "en" | "uk", change: "lines" | "header") {
  const objects = OBJECTS.map((entry) => ({
    ...entry,
    tabularSections: entry.tabularSections.map((section) => ({
      ...section,
      title: { en: "Goods", uk: "Товари" },
    })),
  }))
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  seed(fake, 1, 1)
  const made = createTestRuntime({ fake, catalog: testCatalog(objects) })
  runtimes.push(made.runtime)
  // Людина прийшла зі списку: епоху версій сесія вже знає.
  made.runtime.preload({ kind: "card", object: TASK, key: key(1) })
  await settle()
  const server = documentServer(made, TASK)
  if (change === "lines")
    server.hook((lines) => [...lines, { id: key(77), qty: 7 }])
  const { container } = render(
    createElement(
      MessagesProvider,
      { locale },
      createElement(
        CatalogProvider,
        { catalog: made.catalog },
        createElement(
          NavigationProvider,
          {
            adapter: {
              openCard: vi.fn(),
              openList: vi.fn(),
              newCard: () => undefined,
              useExitGuard: () => {},
            },
          },
          createElement(
            DataRuntimeProvider,
            { holder: createRuntimeHolder(made.runtime) },
            createElement(
              SelectedScopeProvider,
              { value: { org: S } },
              createElement(NewCardHost, { object: TASK })
            )
          )
        )
      )
    )
  )
  const flush = () => act(async () => void (await settle()))
  await flush()
  const actions = () => container.querySelector('[data-region="card-actions"]')!
  const button = (label: string) =>
    [...actions().querySelectorAll("button")].find(
      (b) => b.textContent === label
    )!
  const type = (value: string) =>
    act(
      () =>
        void fireEvent.change(
          container.querySelector('[data-field="title"]')!,
          { target: { value } }
        )
    )
  const state = () =>
    container.querySelector<HTMLElement>('[data-region="card"]')!.dataset.draft

  type("first")
  server.loseAnswer()
  fake.hold = isCard
  act(() => void fireEvent.click(button({ en, uk }[locale]["action.save"])))
  await flush()
  type("second")
  fake.hold = undefined
  while (fake.pending.length > 0) {
    act(() => fake.deliverAll())
    await flush()
  }
  expect(state()).toBe("conflict")
  return {
    server,
    button,
    state,
    reason: () => actions().querySelector('[data-hint="transfer-blocked"]'),
  }
}

describe("стандартна картка: чому змін не перенести", () => {
  it.each([
    ["en", en, "Goods"],
    ["uk", uk, "Товари"],
  ] as const)(
    "%s: причина й назва ТЧ стоять при діях до натискання",
    async (locale, texts, title) => {
      const { server, button, reason, state } = await conflicted(
        locale,
        "lines"
      )
      const text = `${texts["lines.transferBlocked"]} ${title}`
      expect(reason()?.textContent).toBe(text)
      expect(button(texts["action.transfer"]).ariaDisabled).toBe("true")
      expect(server.runs()).toHaveLength(1)

      act(() => void fireEvent.click(button(texts["action.takeServer"])))
      expect(state()).toBe("idle")
      expect(reason()).toBeNull()
    }
  )

  it("різниться лише шапка: причини немає, перенести можна", async () => {
    const { button, reason } = await conflicted("en", "header")
    expect(reason()).toBeNull()
    expect(button(en["action.transfer"]).ariaDisabled).not.toBe("true")
  })
})
