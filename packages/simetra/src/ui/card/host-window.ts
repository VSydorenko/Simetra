import { createElement, useEffect, useMemo, useRef } from "react"
import type { ReactElement } from "react"
import {
  NavigationProvider,
  useNavigation,
  type ExitGuard,
  type NavigationAdapter,
  type ProceedExit,
} from "../navigation"
import { Dialog, type DialogProps } from "../primitives/dialog"

/**
 * A modal window with a page host inside: `Esc`, a press outside and «Close» go
 * through the exit guard of that host, and `onClose` follows once it lets go.
 * Not exported from `simetra/ui`.
 */
export function HostWindow(
  props: DialogProps & {
    /**
     * What a card opened from inside does instead of the navigation; stable,
     * because another function is another adapter for the host.
     */
    openCard?: NavigationAdapter["openCard"]
    /**
     * A close that waited for a save is dropped once the save succeeds: the
     * owner closes the window itself.
     */
    staysOnceSaved?: boolean
  }
): ReactElement {
  const { openCard, staysOnceSaved, onClose, children, ...dialog } = props
  const outer = useNavigation()
  // Сторож хоста один: його питає і блокувальник історії, і закриття вікна.
  const guard = useRef<ExitGuard | undefined>(undefined)
  const inner = useMemo<NavigationAdapter>(
    () => ({
      ...outer,
      ...(openCard === undefined ? {} : { openCard }),
      useExitGuard(own) {
        useEffect(() => {
          // Вікно, відкрите з поля цього хоста, ставить свого сторожа крізь цей
          // самий адаптер. Заступивши першого, воно, закрившись, лишило б вікно
          // без сторожа, і введене в ньому зникло б без питання.
          guard.current ??= own
          return () => {
            if (guard.current === own) guard.current = undefined
          }
        }, [own])
        outer.useExitGuard(own)
      },
    }),
    [outer, openCard]
  )
  return createElement(
    Dialog,
    {
      ...dialog,
      onClose() {
        const proceed: ProceedExit = (why) => {
          if (why !== "saved" || staysOnceSaved !== true) onClose()
        }
        if (guard.current?.inApp(proceed, "link") !== "stay") onClose()
      },
    },
    createElement(NavigationProvider, { adapter: inner }, children)
  )
}
