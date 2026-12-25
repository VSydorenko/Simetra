// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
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
async function opened(posted: boolean, without?: Right) {
  const objects = POSTING_OBJECTS.map((o) => ({
    ...o,
    rights: catalogRights({
      actions: ACTIONS.map((action) => ({
        action,
        extents: [{ form: "any" as const }],
      })),
    }),
  }))
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  fake.insert(TASK, taskValues(1, { posted, deletionMark: false }))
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
    openList: vi.fn(),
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
    post: button("action.post") !== undefined,
    unpost: button("action.unpost") !== undefined,
    editable:
      container.querySelector('[data-field-slot="title"] input') !== null,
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
    expect(await opened(posted, without)).toEqual({
      ...shown,
      why: why && en[why],
    })
  }
)
