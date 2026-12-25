// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, useSyncExternalStore } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cardReader, writerOf, type DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import {
  createFormController,
  en,
  uk,
  type FormController,
} from "simetra/ui/model"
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
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { documentServer } from "../../model/__tests__/document-server"
import { NavigationProvider } from "../../navigation"
import { stubDialog } from "../../__tests__/dialog-stub"
import { CardHost } from "../card-host"
import type { CardForm } from "../use-card-form"

// Стандартна картка над справжнім контролером нового документа в `conflict`:
// форма наявного рядка змінених ТЧ не тримає, а картка нового запису (#476)
// дістане ту саму форму. Підставлено лише хук, який цю форму відкриває.

let form: FormController
vi.mock("../use-card-form", () => ({
  useCardForm: (): CardForm => ({
    form,
    state: useSyncExternalStore(form.subscribe, form.getState),
  }),
}))

stubDialog()

const runtimes: DataRuntime[] = []
const releases: (() => void)[] = []
afterEach(() => {
  cleanup()
  for (const release of releases.splice(0)) release()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
  vi.restoreAllMocks()
})

/** Документ знайдено після втраченої відповіді, а чернетка вже інша. */
async function conflicted(locale: "en" | "uk", change: "lines" | "header") {
  const objects = OBJECTS.map((entry) => ({
    ...entry,
    rights: catalogRights(),
    tabularSections: entry.tabularSections.map((section) => ({
      ...section,
      title: { en: "Goods", uk: "Товари" },
    })),
  }))
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  seed(fake, 1, 1)
  const made = createTestRuntime({ fake, catalog: testCatalog(objects) })
  runtimes.push(made.runtime)
  releases.push(
    cardReader(made.runtime, { object: TASK, id: key(1) }).subscribe(() => {})
  )
  await settle()
  const server = documentServer(made, TASK)
  const writer = writerOf(made.runtime)
  form = createFormController({
    target: { new: true, entry: objects[0]!, scope: S },
    open: (id) =>
      cardReader(made.runtime, {
        object: TASK,
        id,
        tabularSections: ["lines"],
      }),
    writer: {
      create: (id, values, tabularSections) =>
        writer.perform(
          TASK,
          "create",
          { new: true, key: id! },
          { values, tabularSections }
        ),
      update: (id, values, base) => writer.update(TASK, id, values, base),
      defaults: () => ({}),
    },
  })
  releases.push(form.subscribe(() => {}))
  form.getState().change([{ field: "title", value: "first" }])
  server.loseAnswer()
  fake.hold = isCard
  form.save()
  await settle()
  form
    .getState()
    .change([
      change === "lines"
        ? { section: "lines", type: "add" }
        : { field: "title", value: "second" },
    ])
  fake.hold = undefined
  while (fake.pending.length > 0) {
    fake.deliverAll()
    await settle()
  }
  expect(form.getState().state).toBe("conflict")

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
              useExitGuard: () => {},
            },
          },
          createElement(
            DataRuntimeProvider,
            { holder: createRuntimeHolder(made.runtime) },
            createElement(CardHost, {
              object: TASK,
              id: server.runs()[0]!.id!,
            })
          )
        )
      )
    )
  )
  await act(async () => void (await settle()))
  const actions = container.querySelector('[data-region="card-actions"]')!
  const button = (label: string) =>
    [...actions.querySelectorAll("button")].find(
      (b) => b.textContent === label
    )!
  return {
    server,
    button,
    reason: () => actions.querySelector('[data-hint="transfer-blocked"]'),
    /** Текст, який скринрідер каже разом із кнопкою. */
    described: (label: string) => {
      const id = button(label).getAttribute("aria-describedby")
      return id === null ? undefined : document.getElementById(id)?.textContent
    },
  }
}

describe("стандартна картка: чому введених рядків не перенести", () => {
  it.each([
    ["en", en, "Goods"],
    ["uk", uk, "Товари"],
  ] as const)(
    "%s: причина й назва ТЧ стоять при діях до натискання",
    async (locale, texts, title) => {
      const { server, button, reason, described } = await conflicted(
        locale,
        "lines"
      )
      const text = `${texts["lines.transferBlocked"]} ${title}`
      expect(reason()?.textContent).toBe(text)
      expect(button(texts["action.transfer"]).ariaDisabled).toBe("true")
      for (const action of ["action.transfer", "action.takeServer"] as const)
        expect(described(texts[action])).toBe(text)
      expect(server.runs()).toHaveLength(1)

      act(() => void fireEvent.click(button(texts["action.takeServer"])))
      expect(form.getState().state).toBe("idle")
      expect(reason()).toBeNull()
    }
  )

  it("різниться лише шапка: причини немає, перенести можна", async () => {
    const { button, reason, described } = await conflicted("en", "header")
    expect(reason()).toBeNull()
    expect(button(en["action.transfer"]).ariaDisabled).not.toBe("true")
    expect(described(en["action.takeServer"])).toBeUndefined()
  })
})
