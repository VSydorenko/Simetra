import {
  Outlet,
  useRouter,
  type ErrorComponentProps,
} from "@tanstack/react-router"
import { useEffect, useMemo, useSyncExternalStore } from "react"
import { DataRuntimeProvider } from "simetra/data/react"
import { AppFrame, routerNavigation } from "simetra/shell"
import {
  DeviceSettingsProvider,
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
import { frame } from "./frame"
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
    <div className="app-page" data-simetra-not-found>
      <PageTitle />
      <p>{texts.notFound}</p>
    </div>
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

/** Макет кореня: провайдери T5, рамка навколо маршруту й ефект гідратації. */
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
  // Пара змінюється лише разом із тримачем: до заміни рантайму чи з виходом
  const readUser = () => scope.user
  const user = useSyncExternalStore(scope.holder.subscribe, readUser, readUser)
  // Рамка кличе його, коли кожна картка з правкою вже відпустила людину
  async function onSignOut() {
    const result = await signOut(scope)
    if (result.ok) scope.toLogin()
    return result
  }
  return (
    <app.Provider>
      <NavigationProvider adapter={navigation}>
        <DataRuntimeProvider holder={scope.holder}>
          <DeviceSettingsProvider firstFrame={scope.settings}>
            {/* Те саме значення, що в завантажувачів маршрутів: один вигляд */}
            <SelectedScopeProvider value={selectedScope}>
              <AppFrame
                frame={frame}
                user={user}
                onSignOut={onSignOut}
                notice={<StaleBanner scope={scope} />}
              >
                <Outlet />
              </AppFrame>
            </SelectedScopeProvider>
          </DeviceSettingsProvider>
        </DataRuntimeProvider>
      </NavigationProvider>
    </app.Provider>
  )
}
