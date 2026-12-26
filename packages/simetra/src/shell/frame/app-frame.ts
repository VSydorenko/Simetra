import { useRouterState } from "@tanstack/react-router"
import {
  createElement,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import { useDataRuntime } from "simetra/data/react"
import { blockInput } from "simetra/ui"
import { RECORD_PANEL } from "../record-window"
import { FrameBar, type FrameBarProps } from "./bar"
import { FrameMenu, type FrameMenuProps } from "./menu"

export interface AppFrameProps
  extends
    Pick<FrameMenuProps, "frame" | "user" | "onSignOut">,
    Pick<FrameBarProps, "search" | "create"> {
  /** A strip of the application over the bar, such as «an update is required»; it stays when there is no frame. */
  notice?: ReactNode
  children?: ReactNode
}

/**
 * The whole frame around the page: {@link FrameMenu}, {@link FrameBar} and the
 * place of the page, below `DataRuntimeProvider`, `NavigationProvider` and
 * `SelectedScopeProvider`. The menu and the bar are there while the holder has
 * a data runtime and no route on the screen has `staticData.simetraFrame:
 * false`; the page keeps its state when they come or go. The place of the page
 * is the `<main>` of the document: a page inside renders none of its own. It
 * and a record panel beside it take no input while `onSignOut` runs.
 */
export function AppFrame(props: AppFrameProps): ReactElement {
  const { frame, user, onSignOut, search, create, notice, children } = props
  // Живий тримач, а не контекст маршруту: сесія кінчається й без переходу.
  const runtime = useDataRuntime()
  const allowed = useRouterState({
    select: ({ matches }) =>
      matches.every(({ staticData }) => staticData?.simetraFrame !== false),
  })
  const framed = runtime !== undefined && allowed
  const [open, setOpen] = useState(false)
  // Наступний вхід не починається з відкритого меню.
  if (open && !framed) setOpen(false)
  const close = useCallback(() => setOpen(false), [])
  // Правки вже відпущено: набране, доки сервер відповідає, зникло б без питання.
  const page = useRef<HTMLElement>(null)
  const [signingOut, setSigningOut] = useState(false)
  useLayoutEffect(() => {
    if (!signingOut || page.current === null) return
    // Панель запису — теж місце вводу цієї сторінки, хоч і стоїть у порталі.
    const undo = [page.current, ...document.querySelectorAll(RECORD_PANEL)].map(
      (one) => blockInput(one, { follow: true })
    )
    return () => undo.forEach((free) => free())
  }, [signingOut])
  const signOut = async () => {
    setSigningOut(true)
    try {
      return await onSignOut()
    } finally {
      setSigningOut(false)
    }
  }
  // Обгортки стоять завжди, а меню й смуга мають власні місця: інше дерево
  // перемонтувало б сторінку разом із набраним.
  return createElement(
    "div",
    { className: framed ? "simetra-frame" : undefined },
    framed
      ? createElement(FrameMenu, {
          frame,
          user,
          onSignOut: signOut,
          open,
          onClose: close,
        })
      : null,
    createElement(
      "div",
      { className: framed ? "simetra-frame__body" : undefined },
      createElement("div", { "data-frame-notice": "" }, notice),
      framed
        ? createElement(FrameBar, {
            frame,
            search,
            create,
            menuOpen: open,
            onMenu: () => setOpen((now) => !now),
          })
        : null,
      // Той самий тип завжди: інший перемонтував би сторінку
      createElement(
        "main",
        { ref: page, className: framed ? "simetra-frame__page" : undefined },
        children
      )
    )
  )
}
