// Маршрутизація шляхів сервера авторизації у Fetch-entry host-а (спека П4-F
// §5.4). Модуль легкий: ядро вантажить `load` на першому запиті свого шляху.
import type { AgentOauth } from "./contract"
import { isAgentOauthPath } from "./paths"

type Core = Pick<AgentOauth, "fetch">

/**
 * Routing only: the paths of the authorization server go to `fetch` of the
 * loaded core, the rest to `inner`. `load` runs on the first such request; a
 * failed load is not cached, the next request tries again.
 */
export function withAgentOauth<Rest extends unknown[]>(
  inner: (request: Request, ...rest: Rest) => Response | Promise<Response>,
  load: () => Promise<Core>
): (request: Request, ...rest: Rest) => Promise<Response> {
  let core: Promise<Core> | undefined
  return async (request, ...rest) => {
    const { pathname } = new URL(request.url)
    if (!isAgentOauthPath(pathname)) return inner(request, ...rest)
    // Невдале завантаження не кешується: наступний запит пробує знову
    core ??= load().catch((error: unknown) => {
      core = undefined
      throw error
    })
    return (await core).fetch(request)
  }
}
