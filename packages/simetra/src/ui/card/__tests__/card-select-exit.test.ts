// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { createElement, Profiler } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { UseRowResult } from "simetra/data/react"
import { DataRuntimeProvider } from "simetra/data/react"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  TASK,
  key,
  seed,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { stubDialog } from "../../__tests__/dialog-stub"
import { CatalogProvider } from "../../catalog"
import { NavigationProvider } from "../../navigation"
import { CardHost } from "../card-host"

/*
 * Інваріант: значення схованого рядка немає в документі в жодному кадрі. Список
 * вибору живе в порталі `body`, поза карткою, тож кадри хоста його не бачать:
 * тут кадр — увесь `document.body` разом зі значеннями контролів.
 */

// `purged` над живим рядком: вигляд закрито, а рядок ще в знімку. Ядро такої
// відповіді `useRow` не дає, тож статус підмінено; решта відповіді справжня.
const patch = vi.hoisted(() => ({
  current: {} as Partial<{ status: "purged"; reason: "signed-out" }>,
}))
vi.mock("simetra/data/react", async (original) => {
  const actual = await original<typeof import("simetra/data/react")>()
  return {
    ...actual,
    useRow: (input: Parameters<typeof actual.useRow>[0]): UseRowResult => ({
      ...actual.useRow(input),
      ...patch.current,
    }),
  }
})

stubDialog()

const K = key(1)
const objects = [
  {
    ...task,
    rights: catalogRights(),
    attributes: task.attributes.map((a) =>
      a.name === "status"
        ? {
            ...a,
            enumValues: [
              { name: "Open", label: "label-open" },
              { name: "SecretName", label: "label-secret" },
            ],
          }
        : a
    ),
  },
  ...OBJECTS.slice(1),
]
/** What the select shows of the row: the value, its label and the item marked chosen. */
const SECRETS = ["SecretName", "label-secret", 'aria-selected="true"']

const cleanups: (() => void)[] = []
beforeEach(() => {
  // Без анімацій Base UI прибирає список одразу, і вихід, що пережив рядок,
  // у jsdom не видно. Тут анімація виходу не закінчується ніколи.
  const never = {
    finished: new Promise<never>(() => {}),
    effect: { getTiming: () => ({ duration: 100, iterations: 1 }) },
  }
  Element.prototype.getAnimations = () => [never as unknown as Animation]
  cleanups.push(() => {
    delete (Element.prototype as Partial<Element>).getAnimations
  })
})
afterEach(() => {
  cleanup()
  patch.current = {}
  for (const undo of cleanups.splice(0)) undo()
})

/** The whole document with the live values of its controls. */
const snapshot = () =>
  [
    document.body.outerHTML,
    ...[
      ...document.body.querySelectorAll<HTMLInputElement>(
        "input, textarea, select, button"
      ),
    ].map((c) => `${c.name}=${c.value}`),
  ].join("\n")

/** The part of the document outside the card: portals. */
const outside = (container: HTMLElement) =>
  [...document.body.children]
    .filter((node) => node !== container)
    .map((node) => node.outerHTML)
    .join("\n")

async function opened() {
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  seed(fake, 1, 1)
  fake.edit(TASK, K, { status: "SecretName" })
  const { runtime, catalog } = createTestRuntime({
    fake,
    catalog: testCatalog(objects),
  })
  cleanups.push(() => runtime.dispose())
  const holder = createRuntimeHolder(runtime)
  const adapter = { openCard() {}, openList() {}, useExitGuard() {} }
  const frames: string[] = []
  // Новий елемент щоразу: той самий React не перемалював би.
  const tree = () =>
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        NavigationProvider,
        { adapter },
        createElement(
          DataRuntimeProvider,
          { holder },
          createElement(
            Profiler,
            { id: "card", onRender: () => frames.push(snapshot()) },
            createElement(CardHost, { object: TASK, id: K })
          )
        )
      )
    )
  const view = render(tree())
  await act(async () => void (await settle()))
  const trigger = screen.getByRole("combobox", { name: "status" })
  act(() => trigger.focus())
  await act(async () => void fireEvent.click(trigger, { detail: 0 }))
  await waitFor(() =>
    expect(screen.getByRole("listbox").hasAttribute("data-open")).toBe(true)
  )
  return {
    container: view.container,
    events: serverEvents(runtime),
    holder,
    frames,
    rerender: () => view.rerender(tree()),
  }
}
type Opened = Awaited<ReturnType<typeof opened>>

const state = (o: Opened) =>
  o.container.querySelector('[data-region="card"]')!.getAttribute("data-state")

describe("CardHost — відкритий список вибору зникає разом із рядком", () => {
  // Контроль заглушки: звичайне закриття лишає список у документі.
  it("без події рядка список, що закривається, ще стоїть у body", async () => {
    const o = await opened()
    await act(
      async () =>
        void fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" })
    )
    await act(() => new Promise((done) => setTimeout(done, 50)))
    expect(
      document.querySelector("[role=listbox][data-ending-style]")
    ).not.toBeNull()
    for (const secret of SECRETS.slice(1))
      expect(outside(o.container)).toContain(secret)
  })

  it.each<[string, string | null, (o: Opened) => Promise<void>]>([
    [
      "hidden",
      "hidden",
      (o) => act(() => o.events.rightsNarrowed({ hold: true })),
    ],
    ["removed", "removed", (o) => act(() => o.events.rowRemoved(TASK, K))],
    [
      "purged",
      null,
      (o) => act(async () => o.holder.replace(undefined, "signed-out")),
    ],
    [
      "purged над рядком synced",
      "synced",
      async (o) => {
        patch.current = { status: "purged", reason: "signed-out" }
        act(() => o.rerender())
      },
    ],
  ])("%s — у жодному кадрі документа", async (_, row, event) => {
    const o = await opened()
    expect(state(o)).toBe("synced")
    // Позитивний контроль: значення видно й поза хостом, і в прихованому input.
    for (const secret of SECRETS.slice(1))
      expect(outside(o.container)).toContain(secret)
    expect(o.frames.at(-1)).toContain("status=SecretName")
    expect(document.body.style.overflow).toBe("hidden")
    const before = o.frames.length
    await event(o)
    // Пізній кадр виходу теж рахується.
    await act(() => new Promise((done) => setTimeout(done, 50)))
    const frames = [...o.frames.slice(before), snapshot()]
    expect(o.frames.length).toBeGreaterThan(before)
    for (const frame of frames) {
      for (const secret of SECRETS) expect(frame).not.toContain(secret)
      expect(frame).not.toContain('role="listbox"')
      expect(frame).not.toContain("status=")
    }
    expect(state(o)).toBe(row)
    // Список замикав прокрутку сторінки: без нього вона знову вільна.
    await waitFor(() => expect(document.body.style.overflow).toBe(""))
  })
})
