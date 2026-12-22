import {
  Link,
  Outlet,
  useRouter,
  type ErrorComponentProps,
} from "@tanstack/react-router"
import { useEffect, useMemo, useSyncExternalStore } from "react"
import { DataRuntimeProvider } from "simetra/data/react"
import { routerNavigation } from "simetra/shell"
import { NavigationProvider } from "simetra/ui"
import { consequenceText, errorCodeOf, resolveText } from "simetra/ui/model"
import { app } from "./app"
import { NAV_LINKS } from "./demo-config"
import { errorCode } from "./host-errors"
import type { HostScope } from "./host-scope"
import { signOut } from "./session-actions"
import { startClient } from "./visibility"

/**
 * «Скопіювати код» для підтримки: самого коду на сторінці немає. Мова — `en`,
 * як увесь шаблон.
 */
export function CopyCodeButton({ code }: { code: string }) {
  return (
    <button
      type="button"
      onClick={() => {
        // У небезпечному контексті `clipboard` немає: дія мовчки нічого не
        // робить, як і відмова браузера
        void navigator.clipboard?.writeText(code).catch(() => {})
      }}
    >
      {resolveText("action.copyCode", { locale: "en" })}
    </button>
  )
}

/**
 * `errorComponent` кореня: текст наслідку коду, ніколи `message`
 * (`docs/architecture/host-template.md` «Server Function даних»). Стоїть поза
 * провайдерами й малюється на сервері, тож текст бере з `simetra/ui/model`.
 */
export function RootError({ error }: ErrorComponentProps) {
  const code = errorCode(error)
  const { key, params } = consequenceText({ code: errorCodeOf(code) })
  return (
    <main role="alert" data-simetra-error={code}>
      <p>{resolveText(key, { locale: "en" }, params)}</p>
      <CopyCodeButton code={code} />
    </main>
  )
}

function StaleBanner({ scope }: { scope: HostScope }) {
  const stale = useSyncExternalStore(
    scope.stale.subscribe,
    scope.stale.isStale,
    () => false
  )
  if (!stale) return null
  return (
    <div role="alert" data-simetra-stale>
      <span>Потрібне оновлення застосунку</span>{" "}
      <button type="button" onClick={() => window.location.reload()}>
        Оновити
      </button>
    </div>
  )
}

/** Вихід видно лише там, де є що закривати: поки тримач держить рантайм. */
function SignOut({ scope }: { scope: HostScope }) {
  const router = useRouter()
  const signedIn = useSyncExternalStore(
    scope.holder.subscribe,
    () => scope.holder.current() !== undefined,
    () => scope.holder.current() !== undefined
  )
  if (!signedIn) return null
  return (
    <button
      type="button"
      data-action="sign-out"
      onClick={() => {
        void signOut(scope).then((result) => {
          if (result.ok) void router.navigate({ to: "/login", replace: true })
        })
      }}
    >
      Sign out
    </button>
  )
}

/** Макет кореня: провайдери T5, слот банера над маршрутом і ефект гідратації. */
export function RootLayout({ scope }: { scope: HostScope }) {
  const router = useRouter()
  // Адаптер на роутер: новий на кожен кадр перезапускав би блокувальник
  const navigation = useMemo(() => routerNavigation(router), [router])
  // Один раз на гідратацію: звірка, `data-hydrated`, видимість
  useEffect(() => startClient(scope, document, window), [scope])
  // Шина вкладок живе стільки, скільки ефект: StrictMode закриває її й
  // відкриває знову, подвійного слухача не лишається
  useEffect(() => {
    scope.tabs.start()
    return () => scope.tabs.close()
  }, [scope])
  return (
    <app.Provider>
      <NavigationProvider adapter={navigation}>
        <DataRuntimeProvider holder={scope.holder}>
          <StaleBanner scope={scope} />
          <nav>
            {NAV_LINKS.map((link) => (
              <span key={link.to}>
                <Link to={link.to}>{link.label}</Link>{" "}
              </span>
            ))}
            <SignOut scope={scope} />
          </nav>
          <Outlet />
        </DataRuntimeProvider>
      </NavigationProvider>
    </app.Provider>
  )
}
