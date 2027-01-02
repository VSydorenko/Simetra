import {
  createElement,
  useId,
  useRef,
  useState,
  type ReactElement,
} from "react"
import type { ListChoice } from "../list/list-choice"
import type { LookChoice, TableLook } from "../list/table-look"
import { useTexts } from "../messages"
import { fillsScreen } from "../primitives/dialog"
import { useKeptSetting } from "../settings/device-settings"
import { usePinning, useTableSize } from "./table-cover"

/** What a table tells of its look. */
export interface LookOfTable {
  look: TableLook
  /** The height of a row goes by the density. */
  hasDensity: boolean
  /** The element that scrolls the columns sideways; `null` — there is none now. */
  area(this: void): HTMLElement | null
}

/**
 * The section «Look»: a switch for every part of the look this table has now.
 * What it has not is not shown, and the choice of it stays.
 */
export function LookSection(
  props: LookOfTable & {
    edit: NonNullable<ListChoice["edit"]>
    /** The table has its header; without it a row is folded into lines. */
    hasHeader: boolean
  }
): ReactElement {
  const { look, hasDensity, area, edit, hasHeader } = props
  const { message } = useTexts()
  const id = useId()
  const root = useRef<HTMLDivElement | null>(null)
  const pinning = usePinning(area, root)
  // Рядок телефону — ціль дотику: щільність його не міняє.
  const [isPhone, setPhone] = useState(fillsScreen)
  useTableSize(area, () => setPhone(fillsScreen()))
  const [general] = useKeptSetting("density")

  const row = (part: keyof LookChoice, isOn: boolean, words?: string) =>
    createElement(
      "div",
      {
        key: part,
        "data-look": part,
        className: "simetra-table-settings__row",
      },
      createElement(
        "label",
        { className: "simetra-table-settings__field" },
        createElement("input", {
          type: "checkbox",
          checked: isOn,
          "aria-describedby": words && id,
          // Значення, а не «навпаки»: писар може накласти зміну двічі.
          onChange: (event) => edit.setLook({ [part]: event.target.checked }),
        }),
        createElement("span", null, message(`tableLook.${part}`))
      ),
      words &&
        createElement(
          "span",
          { id, className: "simetra-table-settings__lock" },
          words
        )
    )

  return createElement(
    "div",
    {
      ref: root,
      className: "simetra-table-settings__looks",
      "data-region": "table-look",
    },
    createElement("p", null, message("tableLook.about")),
    row("stripes", look.stripes),
    hasHeader ? row("lines", look.lines) : null,
    hasHeader && pinning !== "none"
      ? row(
          "pinned",
          look.pinned,
          look.pinned && pinning === "waits"
            ? message("tableLook.pinnedWaits")
            : undefined
        )
      : null,
    hasHeader && hasDensity && !isPhone
      ? row("dense", look.dense ?? general === "compact")
      : null
  )
}
