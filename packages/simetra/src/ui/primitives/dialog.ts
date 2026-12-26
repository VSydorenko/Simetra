import { AlertDialog as BaseAlertDialog } from "@base-ui/react/alert-dialog"
import { Dialog as BaseDialog } from "@base-ui/react/dialog"
import { X } from "lucide-react"
import {
  createElement,
  Fragment,
  useLayoutEffect,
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

export interface DialogProps {
  /** The accessible name of the window. */
  label: string
  /**
   * The user asks to close: `Esc`, a press outside or the button. The owner
   * closes the window by not rendering it any more, or leaves it as it is.
   */
  onClose(this: void): void
  /**
   * What gets the focus after the window is gone; without it or with `null` —
   * what had it before.
   */
  finalFocus?: ((this: void) => HTMLElement | null) | undefined
  /** Actions of the header, before «Close»: icon buttons, square as it is. */
  actions?: ReactNode
  /**
   * `"top"` — a surface that starts with an input of its own: near the top of
   * the screen, on the whole screen of a phone, without the header and without
   * motion, and the input takes the focus. The content gives a phone its way to
   * close: there is nothing outside to press.
   */
  placement?: "center" | "top"
  children?: ReactNode
}

/**
 * A modal window in a portal of `body`, open while it is rendered. It takes the
 * focus itself, so a screen reader says its name, and `Tab` goes to the actions
 * of the header. Not exported from `simetra/ui`: an application gets a window
 * with its content, as `CardWindow`.
 */
/*
 * `z-index` немає навмисно: списки вибору й поповери з вікна — теж портали, і
 * над ним їх тримає порядок порталів.
 */
export function Dialog(props: DialogProps): ReactElement {
  const { label, onClose, finalFocus, actions, children } = props
  const isTop = props.placement === "top"
  const { message } = useTexts()
  const popup = useRef<HTMLDivElement>(null)
  return createElement(
    BaseDialog.Root,
    useOwnedDialog(onClose),
    createElement(
      BaseDialog.Portal,
      null,
      createElement(BaseDialog.Backdrop, {
        className: "simetra-dialog__backdrop",
        // Вікно з вікна затемнює й те, з якого його відкрито.
        forceRender: true,
      }),
      createElement(
        BaseDialog.Popup,
        {
          className: `simetra-dialog simetra-dialog--${isTop ? "top" : "window"}`,
          ref: popup,
          "aria-label": label,
          // Після дотику Base UI сам фокусував би вікно, а не поле.
          initialFocus: isTop
            ? () => popup.current?.querySelector("input") ?? null
            : popup,
          finalFocus,
        },
        isTop
          ? children
          : createElement(
              Fragment,
              null,
              createElement(
                "div",
                { className: "simetra-dialog__header" },
                actions,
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
                { className: "simetra-dialog__body" },
                children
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
  /** `Esc` answers so too; a press outside answers nothing. */
  onStay(this: void): void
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
    useOwnedDialog(onStay),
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
