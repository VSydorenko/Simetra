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
 * A window or a panel with a page host inside: `Esc`, a press outside and «Close» go
 * through the exit guard of that host, and `onClose` follows once it lets go.
 * Not exported from `simetra/ui`.
 */
export function HostWindow(
  props: DialogProps & {
    /**
     * What a card opened from inside does instead of the navigation; stable,
     * because another function is another adapter for the host. A card opened
     * by itself (`still`) waits until no window with an exit guard of its own
     * stands above.
     */
    openCard?: NavigationAdapter["openCard"]
    /** The list of the record is behind the window: the way to it closes it. */
    isOverList?: boolean
    /**
     * Instead of `onClose` for a close that waited for a save, once it succeeds.
     * With a guarded window above by then, the close is dropped: nobody agreed
     * to lose what that one holds.
     */
    onSaved?(this: void): void
  }
): ReactElement {
  const { openCard, onClose, onSaved = onClose, children, ...rest } = props
  const { isOverList = false, ...dialog } = rest
  const outer = useNavigation()
  // Перший — сторож свого хоста: його питає і блокувальник історії, і закриття
  // вікна. Решта — вікон, відкритих із полів цього хоста: вони ставлять своїх
  // крізь цей самий адаптер.
  const guards = useRef<ExitGuard[]>([])
  const waiting = useRef<(() => void) | undefined>(undefined)
  const close = useRef<() => void>(undefined)
  const inner = useMemo<NavigationAdapter>(
    () => ({
      ...outer,
      ...(isOverList
        ? {
            list: (object: string) =>
              outer.list(object) && (() => void close.current?.()),
          }
        : {}),
      ...(openCard === undefined
        ? {}
        : {
            openCard(object, key, options) {
              const go = () => openCard(object, key, options)
              // Власник прибрав би це вікно разом із верхнім і введеним у
              // ньому. `still` спитають аж тоді: верхнє може лишити тут правку.
              if (options?.still !== undefined && guards.current.length > 1)
                waiting.current = go
              else go()
            },
          }),
      useExitGuard(own) {
        useEffect(() => {
          guards.current.push(own)
          return () => {
            guards.current = guards.current.filter((one) => one !== own)
            // Не одразу: сторож міг лише поступитись наступному в цьому ж кадрі.
            queueMicrotask(() => {
              if (guards.current.length > 1) return
              const go = waiting.current
              waiting.current = undefined
              go?.()
            })
          }
        }, [own])
        outer.useExitGuard(own)
      },
    }),
    [outer, openCard, isOverList]
  )
  const ask = () => {
    const proceed: ProceedExit = (why) => {
      if (why !== "saved") onClose()
      else if (guards.current.length <= 1) onSaved()
    }
    if (guards.current[0]?.inApp(proceed, "link") !== "stay") onClose()
  }
  useEffect(() => void (close.current = ask))
  return createElement(
    Dialog,
    { ...dialog, onClose: ask },
    createElement(NavigationProvider, { adapter: inner }, children)
  )
}
