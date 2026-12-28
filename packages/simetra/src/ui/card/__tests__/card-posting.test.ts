// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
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
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { standardElementId } from "../../../model/schemas"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { NavigationProvider } from "../../navigation"
import {
  askedQuestion as question,
  settleFocus,
} from "../../__tests__/dialog.support"
import { CardHost } from "../card-host"

/*
 * Що права кажуть людині про документ ДО введення. Знімок прав справжній, від
 * фейкового сервера; що відмовить сама база, тут не судиться.
 */

const K = key(1)
const ACTIONS = [
  "read",
  "update",
  "post",
  "unpost",
  "markDeletion",
  "administerRights",
] as const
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
    openReport: () => undefined,
    useExitGuard: () => {},
    leave: (proceed: () => void) => proceed(),
    useLeaving: () => false,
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
  // Питання модальне: поки воно є, натиснути можна лише його кнопки.
  const button = (k: MessageKey) =>
    [...(question() ?? container).querySelectorAll("button")].find(
      (b) => b.textContent === en[k]
    )
  const more = () =>
    container.querySelector<HTMLElement>('[data-action="more"]')
  /** Пункт меню «…»: відкриває меню, якщо воно є. */
  const item = async (k: MessageKey) => {
    if (more() !== null && screen.queryByRole("menu") === null)
      await act(async () => {
        more()!.focus()
        more()!.click()
        await settle()
      })
    return screen
      .queryAllByRole("menuitem")
      .find(({ textContent }) => textContent === en[k])
  }
  return {
    container,
    fake,
    press: (k: MessageKey) =>
      act(async () => {
        button(k)!.click()
        await settle()
      }),
    more,
    item,
    /** Дія з меню «…»: меню зникає, тоді вона йде. */
    choose: async (k: MessageKey) => {
      const chosen = await item(k)
      await act(async () => {
        chosen!.click()
        await settle()
      })
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
      await act(async () => void (await settle()))
    },
    has: (k: MessageKey) => button(k) !== undefined,
    disabled: (k: MessageKey) => button(k)?.getAttribute("aria-disabled"),
    /** Рядок змінив хтось інший. */
    foreign: (changed: Record<string, unknown>) =>
      act(async () => {
        await serverEvents(runtime).foreignChange(TASK, K, changed)
        await settle()
      }),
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

/** Стани біля назви, по порядку. */
const marksOf = (container: HTMLElement) =>
  [...container.querySelector(".simetra-card__marks")!.children].map(
    ({ textContent }) => textContent
  )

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
    marked.container.querySelector('[data-hint="post-blocked"]')?.textContent
  ).toBe(en["outcome.deletionMarked"])
  expect(marksOf(marked.container)).toEqual([
    en["state.deletionMarked"],
    en["posting.notPosted"],
  ])
  cleanup()
  const posted = await opened(true, undefined, documents, {
    deletion_mark: false,
    posted_at: "2026-12-12T09:00:00Z",
    is_published: true,
  })
  expect(
    posted.container.querySelector('[data-field-slot="posted_at"]')
  ).toBeNull()
  // Регістрів немає, тож і вкладки «Рухи»: момент стоїть поруч зі словом.
  // Опубліковане бачить гість: редактор мусить це знати, хоч поля й немає.
  expect(marksOf(posted.container)).toEqual([
    expect.stringMatching(/^Posted 2026-12-12/),
    en["state.published"],
  ])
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

describe("позначка на видалення", () => {
  /** Об'єкт, що має дію; `subordinates` — позначка йде й на підлеглі. */
  const withMark = (subordinates = false) =>
    POSTING_OBJECTS.map((o) => ({
      ...o,
      operationFacts: {
        ...o.operationFacts,
        markDeletion: {
          right: "markDeletion" as const,
          ...(subordinates ? { subordinates: true as const } : {}),
        },
      },
    }))
  const said = () => question()?.querySelector("p")?.textContent

  it.each<{ posted: boolean; without?: Right; offered: boolean }>([
    { posted: false, offered: true },
    { posted: false, without: "markDeletion", offered: false },
    // Непроведений: права скасувати проведення не треба.
    { posted: false, without: "unpost", offered: true },
    { posted: true, offered: true },
    { posted: true, without: "markDeletion", offered: false },
    { posted: true, without: "unpost", offered: false },
  ])(
    "проведено: $posted, бракує $without — кнопка: $offered",
    async ({ posted, without, offered }) => {
      const o = await opened(posted, without, withMark())
      expect((await o.item("action.markDeletion")) !== undefined).toBe(offered)
    }
  )

  it.each([
    ["markDeletion", true],
    ["administerRights", false],
  ] as const)(
    "право називає факт каталогу: бракує %s — кнопка: %s",
    async (without, offered) => {
      const objects = withMark().map((o) => ({
        ...o,
        operationFacts: {
          ...o.operationFacts,
          markDeletion: { right: "administerRights" as const },
        },
      }))
      const o = await opened(false, without, objects)
      expect((await o.item("action.markDeletion")) !== undefined).toBe(offered)
    }
  )

  it("об'єкт без дії кнопки не має", async () => {
    const bare = POSTING_OBJECTS.map((o) => ({
      ...o,
      operationFacts: { ...o.operationFacts, markDeletion: undefined },
    }))
    const o = await opened(false, undefined, bare)
    expect((await o.item("action.markDeletion")) !== undefined).toBe(false)
  })

  it("звичайний запис: без питання в обидва боки, фокус лишається на «…»", async () => {
    const o = await opened(false, undefined, withMark())
    await o.choose("action.markDeletion")
    expect(question()).toBeNull()
    expect(document.activeElement).toBe(o.more())
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ deletionMark: true })
    expect(
      o.container.querySelector('[data-hint="deletion-marked"]')
    ).not.toBeNull()
    await o.choose("action.unmarkDeletion")
    expect(question()).toBeNull()
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ deletionMark: false })
    expect((await o.item("action.markDeletion")) !== undefined).toBe(true)
  })

  it("проведений: питає до команди; «Не позначати» не шле нічого", async () => {
    const o = await opened(true, undefined, withMark())
    await o.choose("action.markDeletion")
    expect(said()).toBe(en["mark.posted"])
    await settleFocus()
    expect(document.activeElement?.textContent).toBe(en["mark.stay"])
    await o.press("mark.stay")
    expect(question()).toBeNull()
    await settleFocus()
    expect(document.activeElement).toBe(o.more())
    expect(o.fake.row(TASK, K)!.values).toMatchObject({
      ...{ posted: true, deletionMark: false },
    })
    await o.choose("action.markDeletion")
    await o.press("mark.confirm")
    expect(o.fake.row(TASK, K)!.values).toMatchObject({
      ...{ posted: false, deletionMark: true },
    })
  })

  it("відмова скасувати проведення: документ проведений, сказано чому не позначено", async () => {
    const o = await opened(true, undefined, withMark())
    o.fake.postingRefuses = true
    await o.choose("action.markDeletion")
    await o.press("mark.confirm")
    expect(o.fake.row(TASK, K)!.values).toMatchObject({
      ...{ posted: true, deletionMark: false },
    })
    expect(o.container.textContent).toContain(en["posting.notMarked"])
  })

  it.each([
    ["action.markDeletion", "mark", false],
    ["action.unmarkDeletion", "unmark", true],
  ] as const)(
    "підлеглі: %s питає; перша кнопка не шле нічого",
    async (press, about, marked) => {
      const o = await opened(false, undefined, withMark(true), {
        deletionMark: marked,
      })
      await o.choose(press)
      expect(said()).toBe(en[`${about}.subordinates`])
      await o.press(`${about}.stay`)
      expect(o.fake.row(TASK, K)!.values).toMatchObject({
        deletionMark: marked,
      })
    }
  )

  it.each([
    // Згода позначити не сміє зняти чужу позначку, також із підлеглих.
    ["позначив", { posted: false, deletionMark: true }, true],
    ["скасував проведення", { posted: false }, false],
  ])(
    "доки вікно відкрите, хтось %s: вікно зникає, нічого не послано",
    async (_, changed, subordinates) => {
      const o = await opened(true, undefined, withMark(subordinates))
      await o.choose("action.markDeletion")
      expect(question()).not.toBeNull()
      await o.foreign(changed)
      expect(question()).toBeNull()
      expect(o.fake.row(TASK, K)!.values).toMatchObject(changed)
    }
  )

  it("наслідок запису невідомий: кнопки немає", async () => {
    const o = await opened(false, undefined, withMark())
    o.fake.afterWrite = "unknown"
    act(
      () =>
        void fireEvent.change(
          o.container.querySelector('[data-field-slot="title"] input')!,
          { target: { value: "mine" } }
        )
    )
    expect(
      (await o.item("action.markDeletion"))?.getAttribute("aria-disabled")
    ).toBe("true")
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
    await o.press("action.save")
    expect((await o.item("action.markDeletion")) !== undefined).toBe(false)
  })

  it("позначка є, а дії немає: кнопки немає, «Провести» каже чому не можна", async () => {
    const bare = withMark().map((o) => ({
      ...o,
      operationFacts: { ...o.operationFacts, markDeletion: undefined },
    }))
    const o = await opened(false, undefined, bare, { deletionMark: true })
    expect((await o.item("action.unmarkDeletion")) !== undefined).toBe(false)
    expect(o.post?.getAttribute("aria-disabled")).toBe("true")
    expect(o.container.textContent).toContain(en["outcome.deletionMarked"])
  })

  it("проведений, опублікований, з підлеглими: одне вікно, три речення", async () => {
    const documents = withMark(true).map((o) => ({
      ...o,
      attributes: [
        ...o.attributes,
        {
          id: standardElementId(o.id, { logicalName: "published" }),
          ...{ name: "published", column: "published" },
          ...{ type: "Boolean" as const, required: false },
          ...{ insert: false, update: false },
        },
      ],
    }))
    const o = await opened(true, undefined, documents, {
      ...{ deletionMark: false, published: true },
    })
    await o.choose("action.markDeletion")
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1)
    expect(said()).toBe(
      `${en["mark.posted"]} ${en["mark.published"]} ${en["mark.subordinates"]}`
    )
  })
})

it("проведений документ, рядки якого лише показано, має той самий підсумок", async () => {
  const totals = POSTING_OBJECTS.map((o) => ({
    ...o,
    tabularSections: o.tabularSections.map((section) => ({
      ...section,
      attributes: section.attributes.map((one) =>
        one.name === "qty" ? { ...one, total: true as const } : one
      ),
    })),
  }))
  const strip = async (without?: Right) => {
    const o = await opened(true, without, totals)
    return {
      lines: o.lines,
      text: [...o.container.querySelectorAll(".simetra-card__total")].map(
        ({ textContent }) => textContent
      ),
    }
  }
  const text = ["Lines 1", "Total 4"]
  expect(await strip("update")).toEqual({ lines: false, text })
  cleanup()
  expect(await strip()).toEqual({ lines: true, text })
  cleanup()
  // Без підсумку таблиця показу лишається без низу.
  const { container } = await opened(true, "update")
  expect(container.querySelector("[data-line-key]")).not.toBeNull()
  expect(container.querySelector(".simetra-card__table-foot")).toBeNull()
})
