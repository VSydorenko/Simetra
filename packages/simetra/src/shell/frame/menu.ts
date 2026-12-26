import { useRouter } from "@tanstack/react-router"
import { House, PanelLeft } from "lucide-react"
import {
  createElement,
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
} from "react"
import { useDataRuntime } from "simetra/data/react"
import {
  Button,
  RefusalText,
  useDeviceSetting,
  useNavigation,
  useTexts,
} from "simetra/ui"
import { errorCodeOf } from "simetra/ui/model"
import type { Frame } from "./define"
import { usePlace, useSections } from "./hooks"
import { FrameLink, SectionList } from "./links"
import { DIALOG, inertOutside } from "./outside"

/** The user the application names in the frame. */
export interface FrameUser {
  /** Whose name it is: it is shown only in the data runtime of this subject. */
  readonly subject: string
  readonly name: string
}

/** The answer of the sign-out request; `code` of a refusal gives its text. */
export interface SignOutResult {
  readonly ok: boolean
  readonly code?: string | undefined
}

export interface FrameMenuProps {
  frame: Frame
  user?: FrameUser | undefined
  /**
   * Ends the session. The menu calls it only after every screen with unsaved
   * edits has let the user go (`NavigationAdapter.leave`). After a refusal the
   * session and the edits stay, and its text stands by the button.
   */
  onSignOut: () => Promise<SignOutResult>
  /** Whether the menu is open on a phone; a wide screen always shows it. */
  open?: boolean | undefined
  /** Esc, a press outside the menu and a navigation ask to close it. */
  onClose?: (() => void) | undefined
}

/** Перші літери двох перших слів; пошта дає одну. */
const initials = (name: string) =>
  name
    .split(/\s+/)
    .flatMap((word) => Array.from(word)[0] ?? [])
    .slice(0, 2)
    .join("")
    .toUpperCase()

/**
 * The menu: the home page, the sections of {@link useSections}, the user and
 * the sign-out. On a phone the same element lies off the screen until `open`;
 * it is not a dialog.
 */
export function FrameMenu(props: FrameMenuProps): ReactElement {
  const { frame, open = false, onClose } = props
  const { message, title } = useTexts()
  const { page } = usePlace(frame)
  const sections = useSections(frame)
  const [collapsed, setCollapsed] = useDeviceSetting("menuCollapsed")
  const menu = useRef<HTMLElement>(null)
  const scrim = useRef<HTMLDivElement>(null)
  useFocusInside(menu, open)
  useClosing(menu, scrim, open, onClose)
  const name = title(
    "application",
    frame.application.title,
    frame.application.name
  )
  const state = open ? "open" : "closed"
  return createElement(
    Fragment,
    null,
    createElement("div", {
      ref: scrim,
      className: "simetra-frame-scrim",
      "data-state": state,
      onClick: onClose,
    }),
    createElement(
      "aside",
      {
        ref: menu,
        className: "simetra-frame-menu",
        "data-region": "frame-menu",
        "data-state": state,
        // Лише на широкому екрані: висувне меню завжди повне, це каже стиль.
        "data-collapsed": collapsed ? "" : undefined,
      },
      createElement(
        "div",
        { className: "simetra-frame-menu__application" },
        createElement(
          "span",
          { className: "simetra-frame-menu__logo", "aria-hidden": true },
          initials(name).slice(0, 1)
        ),
        createElement("span", { className: "simetra-frame-menu__name" }, name),
        createElement(
          "span",
          { className: "simetra-frame-menu__collapse" },
          createElement(
            Button,
            {
              variant: "ghost",
              "data-action": "collapse-menu",
              onClick: () => setCollapsed(!collapsed),
            },
            createElement(PanelLeft, { size: 16, "aria-hidden": true }),
            createElement(
              "span",
              { className: "simetra-hidden-text" },
              message(collapsed ? "frame.expand" : "frame.collapse")
            )
          )
        )
      ),
      createElement(
        "nav",
        {
          className: "simetra-frame-menu__sections",
          "aria-label": message("frame.menu"),
          // Посилання на ту саму сторінку переходу не дає, а меню закриває.
          onClick: (event: MouseEvent) => {
            if ((event.target as Element).closest("a") !== null) onClose?.()
          },
        },
        createElement(
          FrameLink,
          {
            to: "/",
            className: "simetra-frame-item",
            current: page === "home" ? "page" : undefined,
            "data-home": "",
            title: message("frame.home"),
          },
          createElement(House, { size: 16, "aria-hidden": true }),
          createElement("span", null, message("frame.home"))
        ),
        sections.map((section) =>
          createElement(SectionList, {
            key: section.name,
            section,
            heading: "p",
          })
        )
      ),
      createElement(UserRow, props)
    )
  )
}

/** Фокус заходить у відкрите меню й вертається на кнопку, що його відкрила. */
function useFocusInside(
  menu: { readonly current: HTMLElement | null },
  open: boolean
) {
  const opener = useRef<Element | null>(null)
  useLayoutEffect(() => {
    const element = menu.current
    if (element === null) return
    const document = element.ownerDocument
    if (open) {
      // Повторний ефект StrictMode бачить уже фокус у меню.
      opener.current ??= document.activeElement
      const link =
        element.querySelector<HTMLElement>("a[aria-current]") ??
        element.querySelector<HTMLElement>("a")
      link?.focus({ preventScroll: true })
      return inertOutside(element)
    }
    // Не в прибиранні ефекту: там React після зміни DOM ставить фокус назад.
    const before = opener.current
    opener.current = null
    const active = document.activeElement
    // Хто вже пішов деінде, того місця не чіпаємо.
    if (
      before === null ||
      (active !== document.body && !element.contains(active))
    )
      return
    // Safari не дає кнопці фокуса від натиску мишею чи пальцем.
    const button =
      before === document.body
        ? document.querySelector<HTMLElement>('[data-action="menu"]')
        : (before as HTMLElement)
    button?.focus({ preventScroll: true })
  }, [menu, open])
}

function useClosing(
  menu: { readonly current: HTMLElement | null },
  scrim: { readonly current: HTMLElement | null },
  open: boolean,
  onClose: (() => void) | undefined
) {
  const { history } = useRouter()
  useEffect(() => {
    const window = menu.current?.ownerDocument.defaultView
    if (!open || onClose === undefined || !window) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      // Esc у вікні питання поверх меню закриває лише його.
      if ((event.target as Element).closest?.(DIALOG)) return
      onClose()
    }
    // Екран став широким: меню стоїть на місці, а сторінка лишилась би
    // недоступною. Ширину, з якої меню висувне, знають лише стилі.
    const onResize = () => {
      if (
        scrim.current !== null &&
        window.getComputedStyle(scrim.current).display === "none"
      )
        onClose()
    }
    window.addEventListener("keydown", onKey)
    window.addEventListener("resize", onResize)
    const unsubscribe = history.subscribe(onClose)
    return () => {
      window.removeEventListener("keydown", onKey)
      window.removeEventListener("resize", onResize)
      unsubscribe()
    }
  }, [menu, scrim, open, onClose, history])
}

function UserRow(props: Pick<FrameMenuProps, "user" | "onSignOut">) {
  const { user, onSignOut } = props
  const { message } = useTexts()
  const { leave } = useNavigation()
  // Тип цього не пустить, а адаптер, зібраний раніше, мовчав би до натиску.
  if (typeof leave !== "function") {
    throw new TypeError(
      "FrameMenu: the navigation adapter has no leave. " +
        "Sign-out asks every screen with unsaved edits first, and only the adapter knows them. " +
        "Use routerNavigation of simetra/shell, or add leave(proceed) to your NavigationAdapter: ask each guard of useExitGuard and call proceed when none objects. " +
        "(shell.navigation-leave-missing)"
    )
  }
  const runtime = useDataRuntime()
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<{ code: string | undefined }>()
  const signOut = async () => {
    setBusy(true)
    // Обрив запиту — теж відмова: зайнята назавжди кнопка не дала б повторити.
    let result: SignOutResult
    try {
      result = await onSignOut()
    } catch {
      result = { ok: false }
    }
    setBusy(false)
    if (!result.ok) setRefusal({ code: result.code })
  }
  // Ім'я людини, чий це рантайм: інша вкладка могла вже ввійти іншою.
  const name = user?.subject === runtime?.subject ? user?.name : undefined
  return createElement(
    "div",
    { className: "simetra-frame-menu__user" },
    name
      ? createElement(
          "span",
          { className: "simetra-frame-menu__initials", "aria-hidden": true },
          initials(name)
        )
      : null,
    name
      ? createElement(
          "span",
          {
            className: "simetra-frame-menu__name",
            // Довге ім'я обрізає місце кнопки.
            title: name,
            "data-user": "",
          },
          name
        )
      : null,
    createElement(
      Button,
      {
        variant: "ghost",
        busy,
        "data-action": "sign-out",
        onClick: () => {
          setRefusal(undefined)
          leave(() => void signOut())
        },
      },
      message("action.signOut")
    ),
    // Вузол стоїть завжди, порожній не показано: диктор каже текст, щойно той з'явиться.
    createElement(
      "div",
      {
        role: "alert",
        className: "simetra-frame-menu__refusal",
        "data-code": refusal && errorCodeOf(refusal.code),
      },
      refusal === undefined
        ? null
        : createElement(RefusalText, {
            error: { code: errorCodeOf(refusal.code) },
          })
    )
  )
}
