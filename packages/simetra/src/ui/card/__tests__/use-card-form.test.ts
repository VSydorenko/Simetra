// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement, StrictMode, Suspense, type ReactElement } from "react"
import { afterEach, describe, expect, it } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider, useWriter } from "simetra/data/react"
import { draftOwner } from "simetra/ui/model"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  TASK,
  isCard,
  key,
  readsOf,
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
import { useCardForm, type CardForm } from "../use-card-form"

// Лише те, що додає React: життя контролера між кадрами, у StrictMode й у
// рендері, якого React не закомітив. Правила форми судять тести контролера.

const K = key(1)
const OTHER = key(2)
const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

function world() {
  const objects = OBJECTS.map((o) => ({ ...o, rights: catalogRights() }))
  const make = () => {
    const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
    seed(fake, 1, 2)
    const made = createTestRuntime({ fake, catalog: testCatalog(objects) })
    runtimes.push(made.runtime)
    return { ...made, fake }
  }
  const first = make()
  const holder = createRuntimeHolder(first.runtime)
  const wrap = (child: ReactElement) =>
    createElement(DataRuntimeProvider, { holder }, child)
  const runs = () =>
    first.wire.calls.flatMap(({ request }) =>
      request.type === "run" ? [request.operation] : []
    )
  return { ...first, make, holder, wrap, runs }
}

/** Кадри форми за порядком; `wait` не дає React закомітити рендер. */
function probe() {
  const frames: CardForm[] = []
  function Body(props: { id: string; wait?: Promise<void> | undefined }) {
    const form = useCardForm({ object: TASK, id: props.id }, task)
    frames.push(form)
    if (props.wait !== undefined) throw props.wait
    return createElement("p", null, String(form.state.values.title))
  }
  /** Як `CardHost`: власник чернетки — ключ тіла. */
  function Host(props: { id: string }) {
    const owner = draftOwner(useWriter(), TASK, props.id)
    return createElement(Body, { key: owner, id: props.id })
  }
  return { Body, Host, last: () => frames.at(-1)! }
}

const type = (form: CardForm, title: string) =>
  act(() =>
    expect(form.state.change([{ field: "title", value: title }])).toEqual([
      "ok",
    ])
  )

describe("useCardForm", () => {
  it("StrictMode: введене переживає подвійне монтування, запис один, кадр показує рядок сервера", async () => {
    const o = world()
    const p = probe()
    const view = render(
      createElement(StrictMode, null, o.wrap(createElement(p.Host, { id: K })))
    )
    await act(settle)
    expect(view.container.textContent).toBe("t1")
    type(p.last(), "mine")
    expect(view.container.textContent).toBe("mine")
    await act(async () => {
      expect(p.last().form.save()).toBe(true)
      await settle()
    })
    expect(o.runs()).toMatchObject([{ values: { title: "mine" } }])
    expect(p.last().state).toMatchObject({ state: "idle", edited: new Set() })
    await act(async () => {
      await serverEvents(o.runtime).foreignChange(TASK, K, { title: "theirs" })
      await settle()
    })
    expect(view.container.textContent).toBe("theirs")
  })

  it("рендер, якого React не закомітив, картки не читає", async () => {
    const o = world()
    const p = probe()
    const cards = () => readsOf(o.fake, TASK).filter(isCard).length
    let open = () => {}
    const wait = new Promise<void>((resolve) => (open = resolve))
    const tree = (blocked: boolean) =>
      o.wrap(
        createElement(
          Suspense,
          { fallback: "…" },
          createElement(p.Body, { id: K, wait: blocked ? wait : undefined })
        )
      )
    const view = render(tree(true))
    await act(settle)
    // Рендер справді був, а коміту не було.
    expect(p.last().state.values).toEqual({})
    expect(view.container.textContent).toBe("…")
    expect(cards()).toBe(0)
    view.rerender(tree(false))
    await act(async () => {
      open()
      await settle()
    })
    expect(view.container.textContent).toBe("t1")
    expect(cards()).toBeGreaterThan(0)
  })

  it("відкинуте оновлення змонтованої картки введеного не губить", async () => {
    const o = world()
    const p = probe()
    const tree = (wait?: Promise<void>) =>
      o.wrap(
        createElement(
          Suspense,
          { fallback: "…" },
          createElement(p.Body, { id: K, wait })
        )
      )
    const view = render(tree())
    await act(settle)
    type(p.last(), "mine")
    view.rerender(tree(new Promise(() => {})))
    expect(view.container.textContent).toContain("…")
    view.rerender(tree())
    await act(settle)
    expect(p.last().state.values).toMatchObject({ title: "mine" })
    expect(p.last().form.atRisk()).toBe("unsaved")
  })

  it("інший рядок і інший рантайм — чиста форма над своїми портами", async () => {
    const o = world()
    const p = probe()
    const view = render(o.wrap(createElement(p.Host, { id: K })))
    await act(settle)
    type(p.last(), "mine")
    view.rerender(o.wrap(createElement(p.Host, { id: OTHER })))
    await act(settle)
    expect(p.last().state).toMatchObject({
      values: { title: "t2" },
      edited: new Set(),
    })
    type(p.last(), "mine 2")
    const next = o.make()
    await act(async () => {
      o.holder.replace(next.runtime)
      await settle()
    })
    expect(p.last().state).toMatchObject({
      values: { title: "t2" },
      edited: new Set(),
    })
    type(p.last(), "to the new one")
    await act(async () => {
      p.last().form.save()
      await settle()
    })
    expect(o.runs()).toEqual([])
    expect(next.fake.row(TASK, OTHER)!.values).toMatchObject({
      title: "to the new one",
    })
  })
})
