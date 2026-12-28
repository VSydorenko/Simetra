import { Menu } from "lucide-react"
import {
  createElement,
  Fragment,
  type MouseEvent,
  type ReactElement,
} from "react"
import { Button, useTexts } from "simetra/ui"
import type { Frame } from "./define"
import { usePlace, type Place } from "./hooks"
import { FrameLink } from "./links"
import { FrameCreate, FrameSearch } from "./search"

export interface FrameBarProps {
  frame: Frame
  /** Whether the menu is open on a phone. */
  menuOpen?: boolean | undefined
  /** The press of the menu button, shown on a phone; without it there is none. */
  onMenu?: (() => void) | undefined
  /** `false` — no search over the application, and no `Ctrl K`. */
  search?: boolean | undefined
  /** `false` — no «Create» with the objects of the menu. */
  create?: boolean | undefined
}

/**
 * The bar over the page: the menu button of a phone, the place of
 * {@link usePlace}, the search with its `Ctrl K` and «Create». Render it below
 * `DeviceSettingsProvider`: the palette changes the theme and lists the records
 * this browser keeps.
 */
export function FrameBar(props: FrameBarProps): ReactElement {
  const { frame, menuOpen = false, onMenu, search, create } = props
  const { message } = useTexts()
  return createElement(
    "header",
    { className: "simetra-frame-bar", "data-region": "frame-bar" },
    onMenu === undefined
      ? null
      : createElement(
          "div",
          { className: "simetra-frame-bar__menu" },
          createElement(
            Button,
            {
              variant: "ghost",
              "data-action": "menu",
              "aria-expanded": menuOpen,
              onClick: onMenu,
            },
            createElement(Menu, { size: 16, "aria-hidden": true }),
            createElement(
              "span",
              { className: "simetra-hidden-text" },
              message("frame.menu")
            )
          )
        ),
    createElement(
      "div",
      { className: "simetra-frame-bar__place" },
      createElement(PlaceText, { place: usePlace(frame) })
    ),
    search === false ? null : createElement(FrameSearch, { frame }),
    create === false ? null : createElement(FrameCreate, { frame })
  )
}

const here = (text: string) =>
  createElement("span", { className: "simetra-frame-bar__here" }, text)

const slash = createElement(
  "span",
  { className: "simetra-frame-bar__slash", "aria-hidden": true },
  "/"
)

function PlaceText({ place }: { place: Place }): ReactElement | null {
  const { page, section, object, record } = place
  const { message } = useTexts()
  if (page === "home") return here(message("frame.home"))
  if (object === undefined) return null
  if (page === "list" || page === "report" || page === "register") {
    return createElement(
      Fragment,
      null,
      section === undefined
        ? null
        : createElement(
            Fragment,
            null,
            createElement(
              "span",
              { className: "simetra-frame-bar__above" },
              section
            ),
            slash
          ),
      here(object.title)
    )
  }
  const { to, open } = object
  const name = page === "new" ? message("card.new") : record
  const list =
    to === undefined || open === undefined
      ? createElement(
          "span",
          { className: "simetra-frame-bar__above" },
          object.title
        )
      : createElement(
          FrameLink,
          {
            to,
            className: "simetra-frame-bar__above simetra-frame-bar__list",
            "data-place": "list",
            onClick: (event: MouseEvent) => {
              // Новій вкладці — сама адреса списку, решті — список, як його
              // залишено: перехід робить навігація, а не посилання.
              if (
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return
              event.preventDefault()
              open()
            },
          },
          object.title
        )
  return createElement(
    Fragment,
    null,
    list,
    name === undefined ? null : createElement(Fragment, null, slash, here(name))
  )
}
