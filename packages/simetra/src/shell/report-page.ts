import { useMatch, useRouter } from "@tanstack/react-router"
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
import { ReportHost, useDeviceSetting } from "simetra/ui"
import { isSame, lastOf, opened, withChoice } from "./frame/record-lists"

/*
 * Сторінка звіту: який екземпляр показано, каже адреса (`?view=<ключ>`), а його
 * налаштування — запис у «Відкритих» цього пристрою. В адресі налаштувань немає: у
 * відборах стоять ключі записів, а адресу надсилають.
 */

const never = () => () => {}

/**
 * Новий ключ екземпляра. Не `crypto.randomUUID`: поза HTTPS, як-от за адресою в
 * мережі, його немає, а перегляд звіту від цього падати не має.
 */
const newView = () =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")

/** Ключ екземпляра з адреси; чужий вхід, як і вся вона. */
export function viewOf(search: unknown): string | undefined {
  const { view } = (search ?? {}) as { view?: unknown }
  return typeof view === "string" && view !== "" && view.length <= 200
    ? view
    : undefined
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
    (key: string, replace: boolean) =>
      void router.navigate({
        to: ".",
        search: { view: key },
        replace,
      } as never),
    [router]
  )

  // Адреса без ключа — пункт меню: до того, на якому людина зупинилась.
  const latest = lastOf(pages, report)?.key
  useEffect(() => {
    if (isKnown && subject !== undefined && view === undefined)
      goTo(latest ?? newView(), true)
  }, [isKnown, subject, view, latest, goTo])

  // Раз на відкриття: закрите в іншій вкладці не вертається, а зміна скоупу під
  // звітом не кладе його в перелік іншої організації. Звіт, якого людина
  // формувати не може, сліду не лишає.
  const answer = useCan("use", report)
  const allowed = answer !== "denied" && answer !== "awaiting-snapshot"
  const written = useRef<string>(undefined)
  // Вибране до того, як запис з'явиться: хост каже його раніше.
  const chosen = useRef<ReportChoice>(undefined)
  useEffect(() => {
    if (!isKnown || here === undefined || subject === undefined || !allowed)
      return
    const visit = `${subject} ${here.key}`
    if (written.current === visit) return
    written.current = visit
    setPages((now) => opened(now, here, chosen.current))
  }, [isKnown, here, subject, allowed, setPages])
  const keep = useCallback(
    (choice: ReportChoice) => {
      chosen.current = choice
      if (here !== undefined) setPages((now) => withChoice(now, here, choice))
    },
    [here, setPages]
  )
  const openAgain = (choice: ReportChoice) => {
    const key = newView()
    setPages((now) => opened(now, { object: report, key }, choice))
    goTo(key, false)
  }

  const saved = here && pages.find((one) => isSame(one, here))
  return createElement(ReportHost, {
    // Інший екземпляр — інший екран: набране в попередньому сюди не переходить.
    key: view ?? "",
    ...{ report, page: true },
    instance: isKnown && view !== undefined ? view : null,
    initial: saved?.settings && { settings: saved.settings, off: saved.off },
    onChoice: keep,
    ...(allowed ? { onOpenAgain: openAgain } : {}),
  })
}
