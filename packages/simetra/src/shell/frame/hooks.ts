import {
  rootRouteId,
  useRouter,
  useRouterState,
  type AnyRouter,
} from "@tanstack/react-router"
import type { LucideIcon } from "lucide-react"
import { useLayoutEffect } from "react"
import type { DataRuntime } from "simetra/data"
import { useCanEach, useDataRuntime, type CanAnswer } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import {
  useCardTitle,
  useNavigation,
  useObjectScope,
  useTexts,
  type RecordTitle,
} from "simetra/ui"
import { findRoute } from "../navigation"
import type { Frame, FrameObject, FrameSubsystem } from "./define"

/** An object of the menu that the user may open. */
export interface SectionObject {
  readonly type: "object"
  /** The logical name, `"<Kind>.<Name>"`. */
  readonly object: string
  readonly title: string
  readonly icon: LucideIcon
  /** The path of the list route, for `Link` of the router. */
  readonly to: string
  /** The address of the list, for an element of your own. */
  readonly href: string
  /** `aria-current`: `"page"` on the list, `"true"` on a card or a new record of the object. */
  readonly current: "page" | "true" | undefined
}

/** A section of the menu, or a subsystem nested in one. */
export interface Section {
  readonly type: "subsystem"
  /** The name of the subsystem. */
  readonly name: string
  readonly title: string
  readonly items: readonly (SectionObject | Section)[]
}

const refOf = (entry: CatalogEntry) => `${entry.kind}.${entry.name}`

const objectsOf = (subsystem: FrameSubsystem): FrameObject[] =>
  subsystem.items.flatMap((item) =>
    item.type === "object" ? [item] : objectsOf(item)
  )

type Page = "home" | "list" | "card" | "new"

const PAGES = [
  ["simetraList", "list"],
  ["simetraCard", "card"],
  ["simetraNew", "new"],
] as const

/**
 * Сторінка, на яку людина йде чи вже прийшла, об'єкт маршруту й ключ картки, усе
 * з однієї адреси: старий ключ під новим об'єктом прочитав би чужий запис. Рядком, щоб
 * кадр був лише на зміну. За адресою, а не за `matches`: ті міняються аж після
 * завантаження, і меню доти стояло б на старому місці.
 */
export function usePage(): {
  page: Page | undefined
  object: string | undefined
  key: string | undefined
} {
  const router = useRouter()
  const found = useRouterState({
    select: ({ location }) => {
      const [routes, params] = router.getMatchedRoutes(location.pathname)
      for (const { options } of [...routes].reverse()) {
        const { staticData } = options
        const page = PAGES.find(([field]) => staticData?.[field] !== undefined)
        if (page !== undefined && staticData?.simetraObject !== undefined)
          return [
            page[1],
            staticData.simetraObject,
            ...(page[1] === "card" ? [String(params.id ?? "")] : []),
          ].join(" ")
      }
      const last = routes.at(-1)
      // Невідома адреса має самий корінь, а його шлях теж `/`.
      return last?.fullPath === "/" && last.id !== rootRouteId ? "home" : ""
    },
  })
  const [page, object, ...key] = found.split(" ")
  return {
    page: (page || undefined) as Page | undefined,
    object,
    // Адресу пише й людина: у ключі може бути пробіл.
    key: key.join(" ") || undefined,
  }
}

/** Адреса шляху дерева застосунку, за потреби — з параметрами. */
export const hrefOf = (
  router: AnyRouter,
  to: string | { to: string; params: Record<string, string> }
) =>
  router.history.createHref(
    router.buildLocation((typeof to === "string" ? { to } : to) as never)
      .publicHref
  )

// Що вже показано в цьому рантаймі. Спільне для всіх читачів розділів, щоб меню
// й головна не розійшлися; новий рантайм починає з порожнього.
const shownIn = new WeakMap<DataRuntime, ReadonlySet<string>>()

function visible(answer: CanAnswer, wasShown: boolean): boolean {
  // Після збою читання прав відповідь знову чекає знімка: показане лишається,
  // інакше меню блимало б, а ще не показане могло б виявитися забороненим.
  if (answer === "awaiting-snapshot") return wasShown
  return answer !== "denied"
}

/**
 * The sections of the menu with the objects the user may read, in the order of
 * the metadata, for a menu of your own. An object without a list route is not
 * there, and neither is a section left without objects; without a data runtime
 * there are none. The right is asked in the scope of the nearest
 * `SelectedScopeProvider`: call the hook below it.
 */
export function useSections(frame: Frame): readonly Section[] {
  const router = useRouter()
  const runtime = useDataRuntime()
  const scopeOf = useObjectScope()
  const { title } = useTexts()
  const { page, object: here } = usePage()

  const paths = new Map<string, string>()
  const targets: { object: string; scope: string | undefined }[] = []
  for (const { entry } of frame.sections.flatMap(objectsOf)) {
    const object = refOf(entry)
    const route = findRoute(router, "simetraList", object)
    if (route === undefined || paths.has(object)) continue
    paths.set(object, route.fullPath)
    targets.push({ object, scope: scopeOf(entry) })
  }
  const answers = useCanEach("read", targets)
  const shown = runtime && shownIn.get(runtime)
  const open = new Set(
    targets.flatMap(({ object }, n) =>
      visible(answers[n]!, shown?.has(object) ?? false) ? [object] : []
    )
  )
  // Після кадру, а не під час нього: показаним є лише те, що дійшло до екрана.
  useLayoutEffect(() => {
    if (runtime !== undefined) shownIn.set(runtime, open)
  })
  // Без рантайму кожна відповідь — «вирішить сервер», і меню показало б усе.
  if (runtime === undefined) return []

  const sectionOf = (one: FrameSubsystem): Section[] => {
    const items = one.items.flatMap((item): (SectionObject | Section)[] => {
      if (item.type === "subsystem") return sectionOf(item)
      const object = refOf(item.entry)
      if (!open.has(object)) return []
      const to = paths.get(object)!
      return [
        {
          type: "object",
          object,
          title: title(`catalog.${object}`, item.entry.title, item.entry.name),
          icon: item.icon,
          to,
          href: hrefOf(router, to),
          current:
            here !== object ? undefined : page === "list" ? "page" : "true",
        },
      ]
    })
    if (items.length === 0) return []
    return [
      {
        type: "subsystem",
        name: one.subsystem.name,
        title: subsystemTitle(title, one),
        items,
      },
    ]
  }
  return frame.sections.flatMap(sectionOf)
}

const subsystemTitle = (
  title: ReturnType<typeof useTexts>["title"],
  { subsystem }: FrameSubsystem
) =>
  title(`catalog.Subsystem.${subsystem.name}`, subsystem.title, subsystem.name)

/** Текст назви, коли її прочитано. */
export const titleText = (title: RecordTitle | undefined) =>
  title?.state === "named" ? title.text : undefined

/** Where the user is or is going to, for a bar of your own. */
export interface Place {
  /** The kind of the page; `undefined` — a page of the application itself. */
  readonly page: "home" | "list" | "card" | "new" | undefined
  /** The title of the section that holds the object, when one does. */
  readonly section: string | undefined
  readonly object:
    | {
        readonly title: string
        /** The path of the list route and its address; `undefined` — no list. */
        readonly to: string | undefined
        readonly href: string | undefined
        /** Opens the list with the address the user left it with. */
        readonly open: (() => void) | undefined
      }
    | undefined
  /** The title of the record on a card; `undefined` while it is not read or may not be shown. */
  readonly record: string | undefined
}

/**
 * The place of the page, by the `staticData` of its route. While a page is
 * loading it is already the place of that page.
 */
export function usePlace(frame: Frame): Place {
  const router = useRouter()
  const navigation = useNavigation()
  const { title } = useTexts()
  const { page, object, key } = usePage()
  const section = frame.sections.find((one) =>
    objectsOf(one).some(({ entry }) => refOf(entry) === object)
  )
  const entry = object === undefined ? undefined : frame.objects.get(object)
  const to = object && findRoute(router, "simetraList", object)?.fullPath
  const record = titleText(useCardTitle(object, key))
  return {
    page,
    record,
    section: section && subsystemTitle(title, section),
    object:
      object === undefined || entry === undefined
        ? undefined
        : {
            title: title(`catalog.${object}`, entry.title, entry.name),
            to,
            href: to && hrefOf(router, to),
            open: navigation.list(object),
          },
  }
}
