import { useMatch, useRouter, useRouterState } from "@tanstack/react-router"
import {
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactElement,
} from "react"
import { useCan, useDataRuntime, type ReportChoice } from "simetra/data/react"
import { reportSettingsSchema } from "simetra/model"
import { ReportHost, useDeviceSetting, useNavigation } from "simetra/ui"
import { isSame, lastOf, opened, withChoice } from "./frame/record-lists"
import { useVisit } from "./frame/visit"
import { newView, type ReportStartState } from "./navigation"

/*
 * Сторінка звіту: який екземпляр показано, каже адреса (`?view=<ключ>`), а його
 * налаштування — запис у «Відкритих» цього пристрою. В адресі налаштувань немає: у
 * відборах стоять ключі записів, а адресу надсилають.
 */

const never = () => () => {}

/** Ключ екземпляра з адреси; чужий вхід, як і вся вона. */
export function viewOf(search: unknown): string | undefined {
  const { view } = (search ?? {}) as { view?: unknown }
  return typeof view === "string" && view !== "" && view.length <= 200
    ? view
    : undefined
}

interface Start {
  readonly choice: ReportChoice
  readonly form: boolean
  readonly derived: boolean
}

/**
 * З чим відкрито сторінку, зі стану переходу. Його могла лишити інша людина цієї
 * вкладки чи інша версія застосунку; чи звіт ще має назване, судить екран.
 */
function startOf(state: object, subject: string): Start | undefined {
  const start = (state as { simetraReportStart?: unknown }).simetraReportStart
  if (typeof start !== "object" || start === null) return undefined
  const { choice, form, derived, ...rest } = start as Record<string, unknown>
  if (rest.subject !== subject) return undefined
  const { settings, off } = (choice ?? {}) as Record<string, unknown>
  const own = reportSettingsSchema.safeParse(settings)
  if (!own.success) return undefined
  // Вимкнені відбори судить та сама схема: форма в них однакова.
  const aside = reportSettingsSchema.safeParse({ ...own.data, filters: off })
  return {
    choice: {
      settings: own.data,
      ...(aside.success && aside.data.filters !== undefined
        ? { off: aside.data.filters }
        : {}),
    },
    form: form === true,
    derived: derived === true,
  }
}

export function ReportPage({ report }: { report: string }): ReactElement {
  const router = useRouter()
  const view = useMatch({
    strict: false,
    select: (match) => viewOf(match.search),
  })
  const subject = useDataRuntime()?.subject
  const [pages, setPages] = useDeviceSetting("openPages")
  // Першому кадру, як і серверу, перелік пристрою невідомий.
  const isKnown = useSyncExternalStore(
    never,
    () => true,
    () => false
  )
  const here = useMemo(
    () => (view === undefined ? undefined : { object: report, key: view }),
    [report, view]
  )
  const goTo = useCallback(
    (key: string) =>
      void router.navigate({
        to: ".",
        search: { view: key },
        replace: true,
      } as never),
    [router]
  )

  // Адреса без ключа — пункт меню: до того, на якому людина зупинилась.
  const latest = lastOf(pages, report)?.key
  useEffect(() => {
    if (isKnown && subject !== undefined && view === undefined)
      goTo(latest ?? newView())
  }, [isKnown, subject, view, latest, goTo])

  const saved = here && pages.find((one) => isSame(one, here))
  const { state, search } = useRouterState({ select: (now) => now.location })
  // Адреса міняється раніше за сторінку: чуже `start` стерла б ще попередня.
  const hasStart = "simetraReportStart" in state && viewOf(search) === view
  // Прийняте тримає сторінка: зі стану його стерто, а формування ще чекає прав.
  // Людина може змінитись і під відкритою сторінкою, тож воно лишається її.
  const taken = useRef<{ of: string; start: Start }>(undefined)
  const own = `${subject} ${view}`
  if (hasStart && subject !== undefined && view !== undefined && !saved) {
    const start = startOf(state, subject)
    if (start !== undefined && taken.current?.of !== own)
      taken.current = { of: own, start }
  }
  const start = taken.current?.of === own ? taken.current.start : undefined

  // Звіт, якого людина формувати не може, сліду не лишає.
  const answer = useCan("use", report)
  const allowed = answer !== "denied" && answer !== "awaiting-snapshot"
  // Вибране до того, як запис з'явиться: хост каже його раніше.
  const chosen = useRef<ReportChoice>(undefined)
  useVisit(
    isKnown && here !== undefined && subject !== undefined
      ? `${subject} ${here.key}`
      : undefined,
    allowed,
    () => setPages((now) => opened(now, here!, chosen.current, start?.derived))
  )
  useEffect(() => {
    if (!hasStart || subject === undefined) return
    const rest = { ...router.latestLocation.state } as ReportStartState
    delete rest.simetraReportStart
    void router.navigate({
      ...{ to: ".", search: true, replace: true, state: rest },
    } as never)
  }, [hasStart, subject, router])
  const keep = useCallback(
    (choice: ReportChoice) => {
      chosen.current = choice
      if (here !== undefined) setPages((now) => withChoice(now, here, choice))
    },
    [here, setPages]
  )
  const { openReport } = useNavigation()
  const openAgain = (choice: ReportChoice) =>
    openReport(report)?.({
      ...{ subject: subject!, choice },
      derived: saved?.derived,
    })

  // Чиї налаштування в стані, ще не відомо: екземпляр узяв би перший варіант.
  const isReady = isKnown && !(hasStart && subject === undefined)
  return createElement(ReportHost, {
    // Інший екземпляр — інший екран: набране в попередньому сюди не переходить.
    key: view ?? "",
    ...{ report, page: true },
    instance: isReady && view !== undefined ? view : null,
    initial:
      start?.choice ??
      (saved?.settings && { settings: saved.settings, off: saved.off }),
    auto: start?.form ?? false,
    onChoice: keep,
    ...(allowed && subject !== undefined ? { onOpenAgain: openAgain } : {}),
  })
}
