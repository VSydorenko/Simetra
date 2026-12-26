import { createRouter } from "@tanstack/react-router"
import { createIsomorphicFn } from "@tanstack/react-start"
import type { DataSnapshot } from "simetra/data"
import type { FrameUser } from "simetra/shell"
import type { FirstFrameSettings } from "simetra/ui"
import { markHydrated } from "#instrument"
import { sanitizeMatchErrors } from "./host-errors"
import {
  createHostScope,
  type AppRouterContext,
  type HostScope,
} from "./host-scope"
import {
  createClientRuntime,
  establishServerSession,
  clientContext,
} from "./host-session"
import { NotFound } from "./root-view"
import { routeTree } from "./routeTree.gen"
import { signalsConfig } from "./server/config"
import { logRouteError } from "./server/route-error"
import { pageSession, pageSettings } from "./server/session"
import { clientSignals } from "./signals-client"
import { ssrTransport } from "./server/ssr-transport"

// Розрізнення сервер/клієнт — будовою (компілятор Start прибирає чужу гілку з
// чужої збірки), як і в `pageSession`: серверний транспорт у клієнтський
// пакет не потрапляє.
const establishSession = createIsomorphicFn()
  .server(async (scope, context: AppRouterContext) => {
    const session = await pageSession()
    scope.user = session?.user
    scope.settings =
      session === null ? undefined : pageSettings(session.claims.sub)
    establishServerSession(scope, context, session?.claims ?? null, (claims) =>
      ssrTransport(claims)
    )
  })
  .client((scope, context: AppRouterContext) => {
    clientContext(scope, context)
    return Promise.resolve()
  })

// Клієнт прав тут не чекає: їх перечитує звірка гідратації
const serverRights = createIsomorphicFn()
  .server((scope: Pick<HostScope, "holder">) =>
    scope.holder.current()?.preloadRights()
  )
  .client(() => undefined)

// Сервер сигналів не збирає (`docs/architecture/host-template.md`
// «Рантайм даних на сервері й у браузері»): клієнтська гілка — єдине місце,
// що тягне `centrifuge`, а компілятор Start прибирає її із серверної збірки
const signalsFactory = createIsomorphicFn()
  .server(
    (
      _scope: Pick<HostScope, "holder" | "toLogin">,
      _url: string
    ): ReturnType<typeof clientSignals> | undefined => undefined
  )
  .client((scope, url) => clientSignals(scope, url))

let signalsUrlCache: string | undefined

/**
 * Адреса Centrifugo лише для SSR (шаблон host-а «Рантайм даних на сервері й у
 * браузері»): ключів підпису клієнт не бачить ніколи.
 * Конфіг перевірено на старті, тож розбір і звірка ключів на кожен `dehydrate`
 * зайві: адреса береться один раз на процес.
 */
const serverSignalsUrl = createIsomorphicFn()
  .server(() => (signalsUrlCache ??= signalsConfig()?.url))
  .client(() => undefined)

/** Що сервер віддає клієнту крім розмітки: знімок рантайму суб'єкта сесії й людина. */
type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json }

/** `data` — знімок T4: за його контрактом це чистий JSON; `null` — сесії чи рантайму немає. */
interface Dehydrated {
  data: Json
  /** Поруч зі знімком, а не в ньому: знімок — дані, а це — сесія. */
  user?: FrameUser
  /** Що сервер узяв із cookie: перший кадр клієнта повторює HTML. */
  settings?: FirstFrameSettings
  /** Лише адреса: не змінна збірки, а те, що сервер читає з оточення. */
  signalsUrl?: string
}

/**
 * Фабрика на кожен запит (`docs/architecture/host-template.md` «Рантайм даних
 * на сервері й у браузері»): рантайм і тримач живуть не довше запиту.
 */
export function getRouter() {
  const scope = createHostScope({
    // Сесії вже немає, зберегти нічого не можна: сторож лише тримав би людину
    // на закритому екрані
    toLogin: () =>
      void router.navigate({
        to: "/login",
        replace: true,
        ignoreBlocker: true,
      }),
    onResponseEnd: (action) => {
      // Без `serverSsr` закрити рантайм запиту нічим: це збій, а не пропуск
      if (router.serverSsr === undefined) {
        throw new Error("serverSsr is missing: the request runtime would leak")
      }
      router.serverSsr.onCleanup(action)
    },
    markHydrated,
    createSignals: (url) => signalsFactory(scope, url),
    establish: (self, context) => establishSession(self, context),
    preloadRights: (pathname) => {
      const [routes] = router.getMatchedRoutes(pathname)
      return routes.some(
        ({ options }) => options.staticData?.simetraFrame === false
      )
        ? undefined
        : serverRights(scope)
    },
  })

  const context: AppRouterContext = {
    data: null,
    host: scope,
    // Видів скоупу шаблон не має. Застосунок кладе сюди вибране значення
    // (`{ <вид>: <ключ> }`): його беруть і завантажувачі, і `RootLayout`
    selectedScope: {},
  }
  const router = createRouter({
    routeTree,
    context,
    // Роутера, а не кореня: збіг, чий loader кинув `notFound`, лишається своїм
    defaultNotFoundComponent: NotFound,
    // Перехід чекає перечитування застарілих даних: екран не показує старе
    defaultStaleReloadMode: "blocking",
    // Індикатор очікування не мерехтить: loader-и даних чекаються SSR
    defaultPendingMs: 60_000,
    defaultPendingMinMs: 0,
    dehydrate: (): Dehydrated => {
      const runtime = scope.holder.current()
      const signalsUrl = serverSignalsUrl()
      return {
        data:
          runtime === undefined
            ? null
            : (runtime.dehydrate() as unknown as Json),
        ...(scope.user === undefined ? {} : { user: scope.user }),
        ...(scope.settings === undefined ? {} : { settings: scope.settings }),
        ...(signalsUrl === undefined ? {} : { signalsUrl }),
      }
    },
    hydrate: (dehydrated) => {
      const { data, user, settings, signalsUrl } = dehydrated as Dehydrated
      // До рантайму й навіть без знімка: вхід з форми теж створює рантайм із сигналами
      if (typeof signalsUrl === "string") scope.signalsUrl = signalsUrl
      // Теж до знімка: `<html>` сервера вже має цей вигляд
      scope.settings = settings
      if (data === null) return
      try {
        scope.holder.hydrateFrom(data as unknown as DataSnapshot, (subject) =>
          createClientRuntime(scope, subject)
        )
      } catch (error) {
        // Негідний знімок не валить гідратацію роутера: клієнт лишається без
        // даних, як анонімний
        // eslint-disable-next-line no-console -- Ж5 #877: гідратація на клієнті ще без журналу
        console.error("[simetra] snapshot rejected", error)
        return
      }
      scope.user = user
      scope.hydrated = true
      context.data = scope.holder
    },
  })

  // Текст помилки loader-а чи `pg` (хост, роль) не має потрапити в дегідрований
  // стан: до `dehydrate()` помилки збігів стають помилками лише з кодом
  // (шаблон host-а «Server Function даних»)
  const load = router.load.bind(router)
  router.load = async (options) => {
    try {
      await load(options)
    } finally {
      if (router.serverSsr !== undefined) {
        sanitizeMatchErrors(router.state.matches, logRouteError)
      }
    }
  }
  return router
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
