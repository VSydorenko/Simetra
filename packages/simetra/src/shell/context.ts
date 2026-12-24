import type { RuntimeHolder } from "simetra/data"
import type { SelectedScope } from "simetra/ui"

/**
 * The router context the simetra routes read (P4-D spec §6). The router
 * factory of the app puts the holder of the request's runtime here; `null`
 * means there is no runtime (an anonymous request), so a loader loads nothing.
 */
export interface SimetraRouterContext {
  data: RuntimeHolder | null
  /**
   * The selected scope for the list loaders: the same value the application
   * gives to `SelectedScopeProvider`, so a loader preloads the view the host
   * subscribes to. It narrows what is shown and decides no access.
   */
  selectedScope?: SelectedScope
}
