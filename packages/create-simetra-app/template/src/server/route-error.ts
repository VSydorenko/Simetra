import { createServerOnlyFn } from "@tanstack/react-start"
import { journal } from "./journal"

// Журнал не має потрапити в клієнтський граф: `router.tsx` кличе цей модуль з
// гілки SSR. Компілятор Start прибирає з клієнтської збірки лише тіло
// `createServerOnlyFn`, тож і назва події, яку вживає тільки це тіло, зникає
// з клієнта разом з ним (страж — маркер `host.route-error` у гейті складу збірки).

/** Назва події помилки маршруту під SSR. */
export const ROUTE_ERROR_EVENT = "host.route-error"

/** Помилка збігу маршруту під SSR: у журнал, а не в `dehydrate()`. */
export const logRouteError = createServerOnlyFn((error: unknown): void => {
  journal().host(ROUTE_ERROR_EVENT, "error", undefined, error)
})
