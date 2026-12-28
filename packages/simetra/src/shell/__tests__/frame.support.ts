import type { AnyRoute, RouterHistory } from "@tanstack/react-router"
import { act, render } from "@testing-library/react"
import { Building2, ListChecks } from "lucide-react"
import { createElement, useState, type ReactElement } from "react"
import type {
  CatalogEntry,
  CatalogEntryReport,
  CatalogSubsystem,
  ClientCatalog,
} from "simetra/model"
import { CardWindow, type SelectedScope } from "simetra/ui"
import { named } from "../../data/store/__tests__/result-support"
import {
  catalogRights,
  withPeriods,
} from "../../model/runtime/__tests__/entries"
import {
  ORG,
  S,
  TASK,
  key,
  org,
  settle,
  task,
} from "../../data/store/__tests__/core-support"
import { AppFrame, type AppFrameProps } from "../frame/app-frame"
import { defineFrame, type Frame } from "../frame/define"
import {
  entityCardRoute,
  entityListRoute,
  entityNewRoute,
  registerRoute,
  reportRoute,
} from "../routes"
import { PRICES } from "../../ui/register/__tests__/registers.support"
import { formOf, harness, memoryRouter, route } from "./support"

/*
 * Рамка над двома об'єктами фейкового сервера: `Task` скоуплений, `Org` —
 * корінь скоупу. Обидва мають контракт прав: без нього кожна відповідь —
 * «вирішить сервер», і тест прав нічого не доводив би.
 */

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

export const OBJECTS_WITH_RIGHTS: CatalogEntry[] = [
  {
    ...task,
    title: { en: "Tasks" },
    presentation: { attribute: "title" },
    // Без ТЧ: та сама читає шапку без `include` і сховала б зайвий вигляд.
    tabularSections: [],
    // Посилання серед полів картки: вона читає його ціль разом із шапкою.
    attributes: task.attributes.map((one) =>
      one.name === "org" ? { ...one, service: undefined } : one
    ),
    rights: catalogRights(),
  },
  { ...org, title: { en: "Companies" }, rights: catalogRights() },
]

/** Регістр, з якого звіт бере поля. */
const HOURS_REGISTER = withPeriods({ ...named, virtualTables: [] })
/** Варіанти груп не мають: числа тест кладе сам. */
export const REPORT: CatalogEntryReport = {
  id: id(800),
  name: "Hours",
  kindLabel: "hours",
  title: { en: "Hours by task" },
  readHash: "a".repeat(64),
  quickSettings: "panel",
  sources: [{ id: id(803), name: "stock", register: HOURS_REGISTER.id }],
  fields: [
    {
      ...{ id: id(802), name: "task", title: { en: "Task" } },
      from: [{ source: id(803), attribute: "task" }],
    },
  ],
  measures: [
    {
      ...{ id: id(801), name: "hours" },
      formula: { type: "number", value: "1" },
    },
  ],
  variants: ["All", "Mine"].map((name, i) => ({
    ...{ id: id(810 + i), name, title: { en: name } },
    period: { named: "thisMonth" as const },
    parts: [{ rows: [{ groups: [] }] }],
    ...{ measures: [id(801)], screen: [], format: [] },
    view: { palette: "blue", layout: "steps", total: "bottom" },
  })),
}
export const HOURS = "Report.Hours"

/** Право читати ціни, рядком знімка. */
export const withPrices = ({ fake }: ReturnType<typeof harness>) => {
  const [row] = fake.rightsSnapshot.rights
  fake.rightsSnapshot = {
    ...fake.rightsSnapshot,
    rights: [
      ...fake.rightsSnapshot.rights,
      { ...row!, object: PRICES.kindLabel, action: "read" },
    ],
  }
  fake.rightsVersion = "4".repeat(64)
  fake.setRegisterRows("InformationRegister.Prices", "records", [])
  fake.setRegisterRows("InformationRegister.Prices", "sliceLast", [])
}

/** Право формувати звіт, рядком знімка. */
export const withUse = ({ fake }: ReturnType<typeof harness>) => {
  const [row] = fake.rightsSnapshot.rights
  fake.rightsSnapshot = {
    ...fake.rightsSnapshot,
    rights: [
      ...fake.rightsSnapshot.rights,
      { ...row!, object: REPORT.kindLabel, action: "use" },
    ],
  }
  fake.rightsVersion = "3".repeat(64)
}

type Item = string | { object: CatalogEntry } | CatalogSubsystem["items"][0]

/** Підсистеми за іменами: рядок в елементах — вкладена підсистема. */
export function subsystems(
  declared: Record<string, Item[]>
): CatalogSubsystem[] {
  const names = Object.keys(declared)
  const idOf = (name: string) => id(900 + names.indexOf(name))
  return names.map((name) => ({
    id: idOf(name),
    name,
    title: { en: `${name} title` },
    items: declared[name]!.map((item) => {
      if (typeof item === "string")
        return { type: "subsystem" as const, subsystem: idOf(item) }
      return "type" in item
        ? item
        : { type: "object" as const, object: item.object.id }
    }),
  }))
}

export const ICONS = { "list-checks": ListChecks, building: Building2 }

export function interfaceOf(
  declared: Record<string, Item[]>
): NonNullable<ClientCatalog["interface"]> {
  return {
    objects: OBJECTS_WITH_RIGHTS.map((entry) => ({
      id: entry.id,
      icon: entry.id === task.id ? "list-checks" : "building",
      form: formOf(entry),
      commands: [],
      elements: { attributes: [], relatedLists: [] },
    })),
    components: [],
    subsystems: subsystems(declared),
  }
}

/** `Work` має задачі й вкладену `Setup` з організаціями; `Empty` — без об'єктів. */
export const MENU = {
  Root: ["Work", "Empty"],
  Work: [{ object: task }, "Setup"],
  Setup: [{ object: org }],
  Empty: [],
} satisfies Record<string, Item[]>

/** Сторінка зі станом: зникне разом із перемонтуванням. */
function Counter() {
  const [count, setCount] = useState(0)
  return createElement(
    "button",
    { "data-count": count, onClick: () => setCount((n) => n + 1) },
    "count"
  )
}

export async function framed(
  options: {
    initial?: string
    /** The same objects by id, with facts a test needs. */
    objects?: CatalogEntry[]
    menu?: Record<string, Item[]>
    root?: string
    selectedScope?: SelectedScope
    /** Default `AppFrame` with the props. */
    frame?: (frame: Frame, page: ReactElement) => ReactElement
    props?: Partial<AppFrameProps>
    /** Before the first render. */
    before?: (made: ReturnType<typeof harness>) => void
    history?: RouterHistory
    /** Routes beside the ones of the frame. */
    more?: (root: AnyRoute) => unknown[]
    /** The catalog has {@link REPORT}, and `/hours` is its route. */
    report?: boolean
    /** The catalog has the prices, and `/prices` is their route. */
    prices?: boolean
  } = {}
) {
  const made = harness({
    objects: options.objects ?? OBJECTS_WITH_RIGHTS,
    interface: interfaceOf(options.menu ?? MENU),
    ...(options.report === true ? { reports: [REPORT] } : {}),
    ...(options.report === true || options.prices !== undefined
      ? {
          registers: [
            ...(options.report === true ? [HOURS_REGISTER] : []),
            ...(options.prices === undefined ? [] : [PRICES]),
          ],
        }
      : {}),
  })
  options.before?.(made)
  const { app, holder } = made
  const frame = defineFrame(made.catalog, {
    ...("root" in options ? { menu: options.root } : { menu: "Root" }),
    icons: ICONS,
  })
  const Task = app.object({ kind: "Catalog", name: "Task" })
  const Org = app.object({ kind: "Catalog", name: "Organization" })
  const light = (made: { staticData: object }) => ({
    staticData: made.staticData,
    component: Counter,
  })
  const { router, navigation, element } = memoryRouter({
    app,
    data: holder,
    selectedScope: options.selectedScope ?? { org: S },
    initial: options.initial ?? "/",
    history: options.history,
    routes: (root: AnyRoute) => [
      route(root, "/", { component: Counter }),
      route(root, "/tasks", light(entityListRoute(Task))),
      route(root, "/my-tasks", light(entityListRoute(Task))),
      route(root, "/tasks/new", light(entityNewRoute(Task))),
      route(root, "/tasks/$id", entityCardRoute(Task)),
      route(root, "/companies", light(entityListRoute(Org))),
      route(root, "/companies/$id", entityCardRoute(Org)),
      route(root, "/own", { component: Counter }),
      route(root, "/login", {
        component: Counter,
        staticData: { simetraFrame: false },
      }),
      ...(options.report === true
        ? [route(root, "/hours", reportRoute(app.report("Hours")))]
        : []),
      ...(options.prices === true
        ? [
            route(
              root,
              "/prices",
              registerRoute(
                app.register({ kind: "InformationRegister", name: "Prices" })
              )
            ),
          ]
        : []),
      ...(options.more?.(root) ?? []),
    ],
    frame: (page) =>
      options.frame?.(frame, page) ??
      createElement(AppFrame, {
        frame,
        onSignOut: () => Promise.resolve({ ok: true }),
        ...options.props,
        children: page,
      }),
  })
  await router.load()
  const { container } = render(element)
  await act(async () => void (await settle()))
  const all = (selector: string) => [
    ...container.querySelectorAll<HTMLElement>(selector),
  ]
  const one = (selector: string) =>
    container.querySelector<HTMLElement>(selector)
  return {
    ...made,
    frame,
    router,
    navigation,
    container,
    all,
    one,
    /** Об'єкти меню в порядку показу. */
    menu: () =>
      all('[data-region="frame-menu"] [data-object]').map(
        (link) => link.dataset.object
      ),
    go: (to: string) =>
      act(async () => {
        await router.navigate({ to })
        await settle()
      }),
  }
}

/** A page with the first task open in a panel beside it. */
export const besidePanel = (root: AnyRoute) =>
  route(root, "/beside", {
    component: () =>
      createElement(CardWindow, {
        object: TASK,
        id: key(1),
        view: "panel",
        onClose: () => {},
        onOpenPage: () => {},
      }),
  })
export const panelTitle = () =>
  document.querySelector<HTMLInputElement>(
    '[role="dialog"] input[data-field="title"]'
  )!

export { ORG, TASK }
