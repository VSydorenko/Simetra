import {
  createRootRouteWithContext,
  HeadContent,
  redirect,
  Scripts,
} from "@tanstack/react-router"
import type { ReactNode } from "react"
import fontCss from "@fontsource-variable/geist/index.css?url"
import platformCss from "simetra/ui/styles.css?url"
import appCss from "../app.css?url"
import { app } from "../app"
import { appearanceAttributes } from "simetra/ui"
import type { AppRouterContext } from "../host-scope"
import { RootError, RootLayout } from "../root-view"

function RootDocument({ children }: { children: ReactNode }) {
  const { host } = Route.useRouteContext()
  return (
    // Лише перший кадр: далі атрибути веде `DeviceSettingsProvider`
    <html lang={app.locale} {...appearanceAttributes(host.settings)}>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  )
}

function Layout() {
  const { host, selectedScope } = Route.useRouteContext()
  return <RootLayout scope={host} selectedScope={selectedScope} />
}

// Маршрути без даних: решта потребує сесії
const PUBLIC_PATHS = new Set(["/", "/login", "/accept-invitation"])

// Сесію й рантайм кореня встановлює `host.establish`; значення `beforeLoad`
// дегідрується, тому він нічого не повертає (текст його помилок і тримач у
// дегідрований стан не йдуть, `docs/architecture/host-template.md`
// «Server Function даних»).
export const Route = createRootRouteWithContext<AppRouterContext>()({
  beforeLoad: async ({ context, location }) => {
    await context.host.establish(context)
    // Без сесії чи з анонімною (рантайму немає) сторінка з даними веде на вхід;
    // знімка в HTML тоді теж немає
    if (context.data === null && !PUBLIC_PATHS.has(location.pathname)) {
      throw redirect({ to: "/login", replace: true })
    }
  },
  // Тут, а не в `beforeLoad`: права їдуть одним запитом із даними сторінки
  loader: ({ context, location }) =>
    context.host.preloadRights(location.pathname),
  // Посиланнями в `<head>`: уже перший кадр сервера має вигляд і розміри
  head: () => ({
    links: [
      { rel: "stylesheet", href: fontCss },
      { rel: "stylesheet", href: platformCss },
      { rel: "stylesheet", href: appCss },
    ],
  }),
  shellComponent: RootDocument,
  component: Layout,
  errorComponent: RootError,
})
