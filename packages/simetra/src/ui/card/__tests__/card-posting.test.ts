// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import { en, type MessageKey } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  POSTING_OBJECTS,
  S,
  TASK,
  key,
  settle,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import {
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { standardElementId } from "../../../model/schemas"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { NavigationProvider } from "../../navigation"
import { CardHost } from "../card-host"

/*
 * Що права кажуть людині про документ ДО введення. Знімок прав справжній, від
 * фейкового сервера; що відмовить сама база, тут не судиться.
 */

const K = key(1)
const ACTIONS = ["read", "update", "post", "unpost"] as const
type Right = (typeof ACTIONS)[number]

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

/** Картка документа людини, якій бракує права `without`. */
async function opened(
  posted: boolean,
  without?: Right,
  document = POSTING_OBJECTS,
  values: Record<string, unknown> = { deletionMark: false }
) {
  const objects = document.map((o) => ({
    ...o,
    rights: catalogRights({
      actions: ACTIONS.map((action) => ({
        action,
        extents: [{ form: "any" as const }],
      })),
    }),
  }))
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  fake.insert(TASK, taskValues(1, { posted, ...values }))
  fake.setLines(TASK, K, "lines", [{ ref: key(11), lineNumber: 1, qty: 4 }])
  grant(
    fake,
    snapshotOf([
      ...ACTIONS.filter((action) => action !== without).map((action) =>
        readRow(S, { action })
      ),
      readRow(S, { object: "organization" }),
    ])
  )
  const catalog = testCatalog(objects)
  const { runtime } = createTestRuntime({ fake, catalog })
  runtimes.push(runtime)
  const adapter = {
    openCard: vi.fn(),
    list: () => undefined,
    newCard: () => undefined,
    useExitGuard: () => {},
  }
  const { container } = render(
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        NavigationProvider,
        { adapter },
        createElement(
          DataRuntimeProvider,
          { holder: createRuntimeHolder(runtime) },
          createElement(CardHost, { object: TASK, id: K })
        )
      )
    )
  )
  await act(async () => void (await settle()))
  const button = (k: MessageKey) =>
    [...container.querySelectorAll("button")].find(
      (b) => b.textContent === en[k]
    )
  return {
    container,
    fake,
    post: button("action.post"),
    unpost: button("action.unpost"),
    editable:
      container.querySelector('[data-field-slot="title"] input') !== null,
    /** Рядки ідуть за полями: редактор є в обох чи в жодному. */
    lines:
      container.querySelector('[data-section="lines"] tbody input') !== null,
    qty: container.querySelector('[data-section="lines"] tbody')?.textContent,
    why: container.querySelector('[data-hint="posted-closed"]')?.textContent,
  }
}

it.each<{
  posted: boolean
  without?: Right
  post: boolean
  unpost: boolean
  editable: boolean
  why?: MessageKey
}>([
  { posted: true, post: false, unpost: true, editable: true },
  {
    ...{ posted: true, without: "update", why: "posting.closedUpdate" },
    ...{ post: false, unpost: true, editable: false },
  },
  {
    ...{ posted: true, without: "unpost", why: "posting.closedUnpost" },
    ...{ post: false, unpost: false, editable: false },
  },
  {
    ...{ posted: true, without: "post", why: "posting.closedPost" },
    ...{ post: false, unpost: true, editable: false },
  },
  { posted: false, post: true, unpost: false, editable: true },
  {
    ...{ posted: false, without: "post" },
    ...{ post: false, unpost: false, editable: true },
  },
])(
  "проведений: $posted, бракує права: $without",
  async ({ posted, without, why, ...shown }) => {
    const o = await opened(posted, without)
    const { post, unpost, editable, why: said } = o
    expect(o.lines).toBe(editable)
    // Закриті рядки однаково видно.
    if (!editable) expect(o.qty).toContain("4")
    expect({
      post: post !== undefined,
      unpost: unpost !== undefined,
      editable,
      why: said,
    }).toEqual({ ...shown, why: why && en[why] })
  }
)

// Стиль імен проєкту міняє ім'я реквізиту, а не його id.
it("snake_case: позначений документ не проводиться, момент проведення показано", async () => {
  const documents = POSTING_OBJECTS.map((o) =>
    o.operationFacts?.post === undefined
      ? o
      : {
          ...o,
          attributes: [
            ...o.attributes.map((a) =>
              a.name === "deletionMark" ? { ...a, name: "deletion_mark" } : a
            ),
            {
              id: standardElementId(o.id, { logicalName: "postedAt" }),
              ...{ name: "posted_at", column: "posted_at" },
              ...{ type: "DateTime" as const, required: false },
              ...{ insert: false, update: false },
            },
            {
              id: standardElementId(o.id, { logicalName: "published" }),
              ...{ name: "is_published", column: "is_published" },
              ...{ type: "Boolean" as const, required: false },
              ...{ insert: false, update: false },
            },
          ],
        }
  )
  const marked = await opened(false, undefined, documents, {
    deletion_mark: true,
    posted_at: null,
  })
  expect(marked.post?.getAttribute("aria-disabled")).toBe("true")
  expect(
    marked.container.querySelector('[data-hint="deletion-marked"]')?.textContent
  ).toBe(en["outcome.deletionMarked"])
  cleanup()
  const posted = await opened(true, undefined, documents, {
    deletion_mark: false,
    posted_at: "2026-12-12T09:00:00Z",
    is_published: true,
  })
  expect(
    posted.container.querySelector('[data-hint="posted"]')?.textContent
  ).toMatch(/2026-12-12/)
  expect(
    posted.container.querySelector('[data-field-slot="posted_at"]')
  ).toBeNull()
  // Опубліковане бачить гість: редактор мусить це знати, хоч поля й немає.
  expect(
    [...posted.container.querySelectorAll("[data-flag]")].map(
      (flag) => flag.textContent
    )
  ).toEqual([en["state.published"]])
})

it.each([
  ["action.saveAndPost", true],
  ["action.save", false],
] as const)(
  "змінено лише рядок: %s несе його на сервер",
  async (press, posted) => {
    const { container, fake, post } = await opened(false)
    expect(post).toBeDefined()
    act(
      () =>
        void fireEvent.change(
          container.querySelector('[data-section="lines"] tbody input')!,
          { target: { value: "5" } }
        )
    )
    const buttons = [...container.querySelectorAll("button")]
    expect(buttons.map((b) => b.textContent)).not.toContain(en["action.post"])
    await act(async () => {
      buttons.find((b) => b.textContent === en[press])!.click()
      await settle()
    })
    expect(fake.linesOf(TASK, K, "lines")).toMatchObject([{ qty: 5 }])
    expect(fake.row(TASK, K)!.values).toMatchObject({ posted })
  }
)

// Без товару накладну зберегти можна, провести — ні: це дві різні позначки.
it("обов'язкове для збереження й для проведення сказано різними словами", async () => {
  const documents = POSTING_OBJECTS.map((o) =>
    o.operationFacts?.post === undefined
      ? o
      : {
          ...o,
          attributes: o.attributes.map((a) =>
            a.name === "notes" ? { ...a, requiredOnPost: true as const } : a
          ),
        }
  )
  const { container } = await opened(false, undefined, documents)
  const said = (name: string) => {
    const field = container.querySelector(`[data-field="${name}"]`)!
    return [
      field.getAttribute("aria-required"),
      document.getElementById(field.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ]
  }
  expect(said("title")).toEqual(["true", en["field.required"]])
  expect(said("notes")).toEqual([null, en["field.requiredOnPost"]])
})
