import { AlertDialog as BaseAlertDialog } from "@base-ui/react/alert-dialog"
import { Dialog as BaseDialog } from "@base-ui/react/dialog"
import { X } from "lucide-react"
import {
  createContext,
  createElement,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import { useTexts } from "../messages"
import { Button } from "./button"

const PRESSES = ["mousedown", "click", "dblclick", "keydown"] as const

/** The press goes on from the previous one: a double press or a held key. */
const isContinued = (event: Event) =>
  event instanceof KeyboardEvent
    ? event.repeat
    : event instanceof MouseEvent && event.detail > 1

function dropContinued(event: Event) {
  if (isContinued(event)) {
    event.preventDefault()
    event.stopImmediatePropagation()
    return
  }
  // Новий `click` серії не кінчає: він буває й завершенням натиску, який
  // вікно закрив своїм `mousedown`.
  if (event.type === "mousedown" || event.type === "keydown")
    for (const type of PRESSES)
      window.removeEventListener(type, dropContinued, true)
}

/**
 * Drops what is left of the series of presses that opened or closed a dialog.
 * The browser gives a press to what is under the pointer or has the focus now,
 * and the user has pressed something else: the row of a window, not the
 * document under it. It ends with the first new press, so it needs no timer;
 * called again meanwhile, it changes nothing.
 */
function dropRestOfPress() {
  for (const type of PRESSES) window.addEventListener(type, dropContinued, true)
}

/**
 * The state of a dialog that lives as long as its owner renders it: a request
 * to close goes to the owner and closes nothing by itself.
 */
/*
 * Відкритий із першого кадру діалог Base UI не дістає `data-starting-style`, а
 * без нього входу немає: тому він відкривається ефектом, до першого кадру на
 * екрані.
 */
function useOwnedDialog(ask: () => void) {
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    setOpen(true)
    dropRestOfPress()
    return dropRestOfPress
  }, [])
  return {
    open,
    onOpenChange(next: boolean) {
      if (!next) ask()
    },
  }
}

/** A dialog as what is opened from inside it sees it. */
export interface DialogPlace {
  /**
   * Whether the keyboard is the dialog's with the focus on the element: inside
   * it or inside what it was opened from. Another dialog over the same window
   * has a keyboard of its own.
   */
  holds(this: void, element: Element | null): boolean
  /** The portal the dialog stands in. */
  portal(this: void): Element | null
}

const DialogPlaceContext = createContext<DialogPlace | undefined>(undefined)

/** The nearest dialog around; `undefined` — the page itself. */
export const useDialogPlace = (): DialogPlace | undefined =>
  useContext(DialogPlaceContext)

const PORTAL = "[data-base-ui-portal]"

/**
 * The user is busy beside the panel, as in the search of the list: a panel that
 * closes by itself after a save leaves the focus there. `under` — the portal of
 * the dialog the panel was opened from: for the panel it is the page.
 */
function isFocusOnPage(under: Element | null | undefined): boolean {
  const { activeElement, body } = document
  if (activeElement === null || activeElement === body) return false
  // Панель і її питання стоять у порталах.
  const portal = activeElement.closest(PORTAL)
  return portal === null || portal === under
}

/** The first input a person sees: a closed tab stays in the page. */
export const shownInput = (root: HTMLElement | null): HTMLElement | null =>
  [...(root?.querySelectorAll("input") ?? [])].find(
    (one) => one.closest("[hidden]") === null
  ) ?? null

/** Ширина екрана, з якої широка панель стоїть поруч зі сторінкою, px. */
const WIDE_BESIDE = 760

/** The wide panel takes the whole screen: this is a phone. */
export const fillsScreen = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia(`(max-width: ${WIDE_BESIDE}px)`).matches

/**
 * - `window` — over the page.
 * - `panel` — at the right edge and not modal: the page beside it takes presses,
 *   input and `Esc`, and none of them closes the panel.
 * - `top` — a surface that starts with an input of its own: near the top of the
 *   screen, on the whole screen of a phone, without the header and without
 *   motion, and the input takes the focus. The content gives a phone its way to
 *   close: there is nothing outside to press.
 */
export type DialogView = "window" | "panel" | "top"

export interface DialogProps {
  /** The accessible name of the window. */
  label: string
  /** `window` by default. */
  view?: DialogView | undefined
  /**
   * A `panel` wide enough for two columns. On a phone it takes the whole screen:
   * nothing beside it is seen, so it keeps the focus and every `Esc`. Without
   * motion: it takes the focus at once.
   */
  isWide?: boolean | undefined
  /**
   * What the content is about: another value replaces the content in the window
   * that stands, and the window takes the focus again.
   */
  subject?: string | undefined
  /**
   * The user asks to close: `Esc`, a press outside or the button. The owner
   * closes the window by not rendering it any more, or leaves it as it is.
   */
  onClose(this: void): void
  /**
   * What gets the focus after the window is gone; without it or with `null` —
   * what had it before; `false` — the focus stays where it is.
   */
  finalFocus?: ((this: void) => HTMLElement | null | false) | undefined
  /**
   * The first input takes the focus instead of the window: a search starts it.
   * Not in a wide panel over a whole phone screen: there the window keeps it.
   */
  startsWithInput?: boolean | undefined
  /**
   * What takes the focus instead of that; `null` — as without it. `fills` — the
   * wide panel takes the whole screen: an input would open the keyboard there.
   */
  startsAt?: ((this: void, fills: boolean) => HTMLElement | null) | undefined
  /** Actions of the header, before «Close»: icon buttons, square as it is. */
  actions?: ReactNode
  children?: ReactNode
}

/**
 * A window or a panel in a portal of `body`, open while it is rendered. It takes
 * the focus itself, so a screen reader says its name, and `Tab` goes to the
 * actions of the header. Not exported from `simetra/ui`: an application gets a window
 * with its content, as `CardWindow`.
 */
/*
 * `z-index` немає навмисно: списки вибору й поповери з вікна — теж портали, і
 * над ним їх тримає порядок порталів.
 */
export function Dialog(props: DialogProps): ReactElement {
  const { label, view = "window", subject, onClose, finalFocus } = props
  const { message } = useTexts()
  const popup = useRef<HTMLDivElement>(null)
  const shown = useRef(subject)
  useEffect(() => {
    if (shown.current === subject) return
    shown.current = subject
    // Другий натиск подвійного забрав би фокус назад на рядок.
    dropRestOfPress()
    // Мікрозадачею: питання, що пішло з попереднім вмістом, вертає фокус теж нею,
    // і без черги він лишився б на рядку, який натиснули.
    queueMicrotask(() => popup.current?.focus({ preventScroll: true }))
  }, [subject])
  const isPanel = view === "panel"
  // Раз, на відкритті: зміна режиму під рукою забрала б фокус.
  const [fills] = useState(() => props.isWide === true && fillsScreen())
  const around = useDialogPlace()
  const place = useMemo<DialogPlace>(
    () => ({
      holds(element) {
        if (popup.current?.contains(element) === true) return true
        // Фокус, який нічого не тримає, сторінці під вікном не належить.
        if (!isPanel && (element === null || element === document.body))
          return true
        return around?.holds(element) === true
      },
      portal: () => popup.current?.closest(PORTAL) ?? null,
    }),
    [isPanel, around]
  )
  const { open, onOpenChange } = useOwnedDialog(onClose)
  const startsWithInput =
    !fills && (view === "top" || props.startsWithInput === true)
  return createElement(
    BaseDialog.Root,
    {
      open,
      modal: fills ? "trap-focus" : !isPanel,
      disablePointerDismissal: isPanel,
      onOpenChange(next, details) {
        // Base UI слухає `Esc` на всьому документі, а поруч із панеллю він
        // належить сторінці: полю пошуку чи відбору. Панель із вікна бере й той,
        // що натиснуто у вікні: саме воно під нею `Esc` уже не слухає.
        if (
          isPanel &&
          !fills &&
          details.reason === "escape-key" &&
          !place.holds(document.activeElement)
        ) {
          details.cancel()
          details.allowPropagation()
          return
        }
        onOpenChange(next)
      },
    },
    createElement(
      BaseDialog.Portal,
      null,
      isPanel
        ? null
        : createElement(BaseDialog.Backdrop, {
            className: "simetra-dialog__backdrop",
            // Вікно з вікна затемнює й те, з якого його відкрито.
            forceRender: true,
          }),
      createElement(
        BaseDialog.Popup,
        {
          ...{
            "data-view": view,
            "data-wide": props.isWide === true ? "" : undefined,
          },
          className: `simetra-dialog simetra-dialog--${view}`,
          ref: popup,
          "aria-label": label,
          // Після дотику Base UI сам фокусував би вікно, а не поле. На весь
          // екран телефона фокус лишається вікну: поле відкрило б клавіатуру, а
          // та сховала б половину вікна.
          initialFocus:
            props.startsAt !== undefined || startsWithInput
              ? () =>
                  props.startsAt?.(fills) ??
                  (startsWithInput ? shownInput(popup.current) : popup.current)
              : popup,
          finalFocus:
            isPanel && finalFocus !== undefined
              ? () => !isFocusOnPage(around?.portal()) && finalFocus()
              : finalFocus,
        },
        createElement(
          DialogPlaceContext.Provider,
          { value: place },
          view === "top"
            ? props.children
            : createElement(
                Fragment,
                null,
                createElement(
                  "div",
                  { className: "simetra-dialog__header" },
                  props.actions,
                  createElement(
                    BaseDialog.Close,
                    {
                      ...{ "data-variant": "ghost" },
                      className: "simetra-button",
                      "aria-label": message("action.close"),
                    },
                    createElement(X, { size: "1.25em", "aria-hidden": true })
                  )
                ),
                createElement(
                  "div",
                  { key: subject, className: "simetra-dialog__body" },
                  props.children
                )
              )
        )
      )
    )
  )
}

export interface QuestionProps {
  title: string
  /** What the question is about: a line over the text. */
  subject?: string | undefined
  text: string
  /** The button that keeps everything as it is; it has the focus. */
  stay: string
  /** The button that acts. */
  leave: string
  /** `Esc` answers so too without `onEscape`; a press outside answers nothing. */
  onStay(this: void): void
  /** When both answers do something: closes the question without either. */
  onEscape?: ((this: void) => void) | undefined
  onLeave(this: void): void
  "data-region": string
}

/**
 * A modal question with two answers, open while it is rendered; not exported
 * from `simetra/ui`. The focus returns to what had it.
 */
export function Question(props: QuestionProps): ReactElement {
  const { title, subject, text, stay, leave, onStay, onLeave } = props
  return createElement(
    BaseAlertDialog.Root,
    useOwnedDialog(props.onEscape ?? onStay),
    createElement(
      BaseAlertDialog.Portal,
      null,
      createElement(BaseAlertDialog.Backdrop, {
        className: "simetra-dialog__backdrop",
        forceRender: true,
        // Натиск повз не відповідь, тож фокус лишається на кнопці.
        onMouseDown: (event) => event.preventDefault(),
      }),
      createElement(
        BaseAlertDialog.Popup,
        {
          ...{ "data-region": props["data-region"] },
          className: "simetra-dialog simetra-dialog--question",
        },
        createElement(
          BaseAlertDialog.Title,
          { className: "simetra-dialog__title" },
          title
        ),
        createElement(
          BaseAlertDialog.Description,
          { className: "simetra-dialog__text" },
          subject === undefined
            ? null
            : createElement(
                "span",
                { className: "simetra-dialog__subject" },
                subject
              ),
          // Пробіл — для диктора: опис вікна він читає одним рядком.
          subject === undefined ? null : " ",
          text
        ),
        createElement(
          "div",
          { className: "simetra-dialog__actions" },
          createElement(Button, { onClick: onStay }, stay),
          createElement(Button, { onClick: onLeave }, leave)
        )
      )
    )
  )
}
