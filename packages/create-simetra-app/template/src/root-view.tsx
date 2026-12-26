import {
  Link,
  Outlet,
  useRouter,
  type ErrorComponentProps,
} from "@tanstack/react-router"
import { useEffect, useMemo, useSyncExternalStore } from "react"
import { DataRuntimeProvider } from "simetra/data/react"
import { routerNavigation } from "simetra/shell"
import {
  Button,
  LiveUpdatesNotice,
  NavigationProvider,
  Notice,
  PageTitle,
  RefusalText,
  SelectedScopeProvider,
  type SelectedScope,
} from "simetra/ui"
import { errorCodeOf, resolveText } from "simetra/ui/model"
import { app } from "./app"
import { NAV_LINKS } from "./demo-config"
import { errorCode } from "./host-errors"
import type { HostScope } from "./host-scope"
import { signOut } from "./session-actions"
import { texts } from "./texts"
import { startClient } from "./visibility"

/**
 * `errorComponent` кореня: текст наслідку коду, ніколи `message`
 * (`docs/architecture/host-template.md` «Server Function даних»). Стоїть поза
 * `RootLayout` і малюється на сервері, тож мову дає власний `app.Provider`.
 */
export function RootError({ error }: ErrorComponentProps) {
  const code = errorCode(error)
  return (
    <app.Provider>
      <main role="alert" data-simetra-error={code} className="app-page">
        <PageTitle />
        <Notice tone="danger" code={code}>
          <RefusalText error={{ code: errorCodeOf(code) }} />
        </Notice>
      </main>
    </app.Provider>
  )
}

/** Невідома адреса: без нього роутер показує власне англійське «Not Found». */
export function NotFound() {
  return (
    <main className="app-page" data-simetra-not-found>
      <PageTitle />
      <p>{texts.notFound}</p>
    </main>
  )
}

/**
 * Банер оновлення застосунку; без нього слот віддано смузі обриву оновлень
 * наживо (`docs/architecture/host-template.md` «Рантайм даних»).
 */
function StaleBanner({ scope }: { scope: HostScope }) {
  const stale = useSyncExternalStore(
    scope.stale.subscribe,
    scope.stale.isStale,
    () => false
  )
  if (!stale) return <LiveUpdatesNotice />
  return (
    <div role="alert" data-simetra-stale>
      <span>{resolveText("app.updateRequired", app)}</span>{" "}
      <button type="button" onClick={() => window.location.reload()}>
        {resolveText("action.reloadPage", app)}
      </button>
    </div>
  )
}

/** Вихід — поки тримач держить рантайм, тобто є що закривати; інакше вхід. */
function SessionLink({ scope }: { scope: HostScope }) {
  const router = useRouter()
  const signedIn = useSyncExternalStore(
    scope.holder.subscribe,
    () => scope.holder.current() !== undefined,
    () => scope.holder.current() !== undefined
  )
  if (!signedIn) return <Link to="/login">{texts.signIn}</Link>
  return (
    <Button
      variant="ghost"
      data-action="sign-out"
      onClick={() => {
        void signOut(scope).then((result) => {
          if (result.ok) void router.navigate({ to: "/login", replace: true })
        })
      }}
    >
      {texts.signOut}
    </Button>
  )
}

/** Макет кореня: провайдери T5, слот банера над маршрутом і ефект гідратації. */
export function RootLayout({
  scope,
  selectedScope = {},
}: {
  scope: HostScope
  selectedScope?: SelectedScope
}) {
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
          <nav className="app-nav">
            {NAV_LINKS.map((link) => (
              <span key={link.to}>
                <Link to={link.to}>{app.title(link.object)}</Link>{" "}
              </span>
            ))}
            <SessionLink scope={scope} />
          </nav>
          {/* Те саме значення, що в завантажувачів маршрутів: один вигляд */}
          <SelectedScopeProvider value={selectedScope}>
            <Outlet />
          </SelectedScopeProvider>
        </DataRuntimeProvider>
      </NavigationProvider>
    </app.Provider>
  )
}
