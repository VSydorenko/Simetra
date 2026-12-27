import { useMatch, useRouter } from "@tanstack/react-router"
import {
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactElement,
} from "react"
import { useCan, useDataRuntime } from "simetra/data/react"
import type { ReportSettings } from "simetra/model"
import { ReportHost, useDeviceSetting } from "simetra/ui"
import { isSame, lastOf, opened, withSettings } from "./frame/record-lists"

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
      goTo(latest ?? crypto.randomUUID(), true)
  }, [isKnown, subject, view, latest, goTo])

  // Раз на відкриття: закрите в іншій вкладці не вертається. Звіт, якого людина
  // формувати не може, сліду не лишає.
  const answer = useCan("use", report)
  const allowed = answer !== "denied" && answer !== "awaiting-snapshot"
  useEffect(() => {
    if (here !== undefined && subject !== undefined && allowed)
      setPages((now) => opened(now, here))
  }, [here, subject, allowed, setPages])
  const keep = useCallback(
    (settings: ReportSettings) => {
      if (here !== undefined)
        setPages((now) => withSettings(now, here, settings))
    },
    [here, setPages]
  )

  return createElement(ReportHost, {
    // Інший екземпляр — інший екран: набране в попередньому сюди не переходить.
    key: view ?? "",
    ...{ report, page: true },
    instance: isKnown && view !== undefined ? view : null,
    initial: here && pages.find((one) => isSame(one, here))?.settings,
    onSettings: keep,
    onOpenAgain: (settings) => {
      const key = crypto.randomUUID()
      setPages((now) => opened(now, { object: report, key }, settings))
      goTo(key, false)
    },
  })
}
