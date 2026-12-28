// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type { CatalogEntry, CatalogEntryAttribute, Filter } from "simetra/model"
import { en } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  ORG,
  S,
  TASK,
  key,
  org,
  seed,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import {
  T,
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider } from "../../navigation"
import { SelectedScopeProvider, type SelectedScope } from "../../selected-scope"
import { ListHost } from "../list-host"

// «Створити» списку: коли його видно, коли воно вимкнене й чому. Право людини —
// справжній знімок прав, а не підставлена відповідь `useCan`.

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle()))

const rightsOf = (action: "create" | "administerRights") =>
  catalogRights({
    actions: [
      { action: "read", extents: [{ form: "any" }] },
      { action, extents: [{ form: "any" }] },
    ],
  })

async function opened(
  options: {
    object?: string
    scope?: SelectedScope
    rows?: number
    route?: boolean
    entry?: Partial<CatalogEntry>
    /** Скоупи, у яких людина має право створювати; без них прав не судимо. */
    mayCreate?: string[]
    /** Скоупи, до яких людина належить. */
    member?: string[]
    holdRights?: boolean
    /** Право, яким каталог обмежує створення. */
    right?: "create" | "administerRights"
    list?: { where: Filter }
  } = {}
) {
  const { object = TASK, rows = 1, route = true, mayCreate } = options
  const { right = "create" } = options
  const objects = OBJECTS.map((o) => ({
    ...o,
    operationFacts: { create: { right } },
    ...(o === org ? { rootCreate: true as const } : {}),
    ...(mayCreate === undefined ? {} : { rights: rightsOf(right) }),
    ...(o === task ? options.entry : {}),
  }))
  const fake = createFakeSource({ objects })
  if (rows > 0) seed(fake, 1, rows)
  if (mayCreate !== undefined)
    grant(
      fake,
      snapshotOf(
        [
          readRow(S),
          readRow(T),
          ...mayCreate.map((scope) => readRow(scope, { action: right })),
        ],
        options.member ?? [S, T]
      )
    )
  if (options.holdRights === true) fake.holdRights = true
  const catalog = testCatalog(objects)
  const { runtime } = createTestRuntime({ fake, catalog })
  runtimes.push(runtime)
  const open = vi.fn()
  const { container } = render(
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        CatalogProvider,
        { catalog },
        createElement(
          SelectedScopeProvider,
          { value: options.scope ?? { org: S } },
          createElement(
            NavigationProvider,
            {
              adapter: {
                openCard: vi.fn(),
                list: vi.fn(),
                newCard: (_, options) =>
                  route ? () => void open(options) : undefined,
                useExitGuard: () => {},
                leave: (proceed: () => void) => proceed(),
                openReport: () => undefined,
                useLeaving: () => false,
              },
            },
            createElement(
              DataRuntimeProvider,
              { holder: createRuntimeHolder(runtime) },
              createElement(ListHost, { object, ...options.list })
            )
          )
        )
      )
    )
  )
  await flush()
  const button = container.querySelector<HTMLElement>('[data-action="create"]')
  return {
    button,
    folder: container.querySelector<HTMLElement>(
      '[data-action="create-folder"]'
    ),
    open,
    disabled: button?.getAttribute("aria-disabled") === "true",
    // Причину диктор читає з опису самої кнопки, а не з сусіднього тексту.
    reason:
      document.getElementById(button?.getAttribute("aria-describedby") ?? "")
        ?.textContent ?? null,
    press: () => act(() => void fireEvent.click(button!)),
  }
}

describe("«Створити» у списку", () => {
  it.each([0, 1])(
    "рядків %i: кнопка є й веде до нового запису",
    async (rows) => {
      const o = await opened({ rows })
      expect(o.disabled).toBe(false)
      o.press()
      expect(o.open).toHaveBeenCalledTimes(1)
    }
  )

  it.each<[string, Parameters<typeof opened>[0]]>([
    ["маршруту нового запису немає", { route: false }],
    ["створювати об'єкт нічим", { entry: { operationFacts: undefined } }],
    ["права створювати немає ніде", { mayCreate: [] }],
    [
      "вибрано скоуп, до якого людина не належить",
      { mayCreate: [T], member: [T] },
    ],
  ])("%s: кнопки немає", async (_, options) => {
    const o = await opened(options)
    expect(o.button).toBeNull()
  })

  it("право є саме в скоупі, який дістане рядок: кнопка діє", async () => {
    const o = await opened({ mayCreate: [S] })
    expect(o.button).not.toBeNull()
    expect(o.disabled).toBe(false)
  })

  // Довідники прав: команду дозволяє `administerRights`, а дії `create` немає.
  it.each([
    [[S], true],
    [[], false],
  ])(
    "право створювати називає каталог; є в скоупах %j — кнопка: %s",
    async (mayCreate, offered) => {
      const o = await opened({ mayCreate, right: "administerRights" })
      expect(o.button !== null).toBe(offered)
    }
  )

  it("скоуп не вибрано: вимкнена, причина каже, що вибрати; натиск нікуди не веде", async () => {
    const o = await opened({ scope: {} })
    expect(o.disabled).toBe(true)
    expect(o.reason).toBe(`${en["state.chooseScope"]}: ${org.name}`)
    o.press()
    expect(o.open).not.toHaveBeenCalled()
  })

  it("скоуп не вибрано, а права немає ніде: сказано вибрати, бо право питають у скоупі", async () => {
    const o = await opened({ scope: {}, mayCreate: [] })
    expect(o.reason).toContain(en["state.chooseScope"])
  })

  it("доки права читаються: вимкнена, причина — перевірка прав", async () => {
    const o = await opened({ mayCreate: [S], holdRights: true })
    expect(o.disabled).toBe(true)
    expect(o.reason).toBe(en["state.checkingRights"])
  })

  it("корінь скоупу вибраного значення не потребує", async () => {
    const o = await opened({ object: ORG, scope: {} })
    expect(o.disabled).toBe(false)
    expect(o.reason).toBeNull()
  })
})

describe("«Створити групу»", () => {
  const standard = (name: string, extra: object) =>
    catalogEntryAttribute({
      ...{ id: `${task.id}#${name}`, name, column: name },
      ...extra,
    })
  const parent = standard("parent", {
    ...{ type: "Ref", ref: { object: task.id, constraint: "self_fk" } },
  })
  const flag = (insert = true) =>
    standard("isFolder", { type: "Boolean", maxLength: undefined, insert })
  const entry = (...more: CatalogEntryAttribute[]) => ({
    entry: { attributes: [...task.attributes, ...more] },
  })

  it("поруч зі «Створити»; обидві дістають групу, якою звужено список", async () => {
    const o = await opened({
      ...entry(parent, flag()),
      list: { where: { attribute: "parent", op: "eq", value: key(7) } },
    })
    expect(o.folder!.textContent).toBe(en["action.createFolder"])
    o.press()
    act(() => void fireEvent.click(o.folder!))
    expect(o.open.mock.calls).toEqual([
      [{ folder: false, parent: key(7) }],
      [{ folder: true, parent: key(7) }],
    ])
  })

  it.each<[string, Parameters<typeof opened>[0], boolean]>([
    ["довідник без груп", entry(parent), true],
    ["ознаки групи створення не пише", entry(parent, flag(false)), true],
    [
      "права створювати немає",
      { ...entry(parent, flag()), mayCreate: [] },
      false,
    ],
  ])("%s: команди немає", async (_, options, creates) => {
    const o = await opened(options)
    expect(o.button !== null).toBe(creates)
    expect(o.folder).toBeNull()
  })
})
