import { SlidersHorizontal } from "lucide-react"
import {
  createElement,
  useEffect,
  useId,
  useState,
  type ReactElement,
} from "react"
import { useCan } from "simetra/data/react"
import type { MessageKey } from "simetra/ui/model"
import type { ListChoice } from "../list/list-choice"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { ChoiceNotice } from "./choice-notice"
import {
  ColumnsActions,
  ColumnsSection,
  type ColumnsOfTable,
} from "./columns-section"
import { LookSection, type LookOfTable } from "./look-section"
import {
  closeTableSettings,
  openTableSettings,
  useIsSettingsOpen,
  type SettingsTable,
} from "./open-settings"
import { useInSettingsPlace } from "./settings-place"
import { SettingsWindow } from "./settings-window"
import { useTableSize } from "./table-cover"

export interface TableSettingsProps
  extends ColumnsOfTable, LookOfTable, Pick<ListChoice, "problem"> {
  /** The table itself: a stable object, its own in every table of the page. */
  table: SettingsTable
  /** What the table is called in the title of the window. */
  name: string
  /** The object that keeps the choice: the right is asked for it. */
  store: string
  /** `undefined` — nothing keeps the choice now: {@link ChoiceNotice} says why. */
  edit: ListChoice["edit"]
  /** The id of the text that says why the button is disabled. */
  reasonId: string
  /**
   * What a narrow table without a header shows of the columns; `undefined` — the
   * table has its header, so its widths act.
   */
  narrowHint(this: void): MessageKey | undefined
}

/**
 * «Settings…» over a table and, while it is open, the window with the sections
 * of this table; absent when the person may not keep a choice.
 */
export function TableSettingsButton(
  props: TableSettingsProps
): ReactElement | null {
  const { table, store, edit } = props
  const { message } = useTexts()
  const id = useId()
  const button = () =>
    [...document.querySelectorAll<HTMLElement>("[data-settings-of]")].find(
      (one) => one.dataset.settingsOf === id
    )
  const isDenied = useCan("create", store) === "denied"
  const mayOpen = !isDenied && edit !== undefined
  const isOpen = useIsSettingsOpen(table) && mayOpen
  // Вибору вже нічого не тримає: вікно само не повернеться, коли він ожиє.
  useEffect(() => {
    if (!mayOpen) closeTableSettings(table)
  }, [mayOpen, table])
  useEffect(() => () => closeTableSettings(table), [table])
  useInSettingsPlace(
    isOpen
      ? createElement(TableSettings, {
          // Інша таблиця — інше вікно: пошук і фокус попередньої їй не належать.
          key: id,
          ...props,
          edit,
          finalFocus: () => button() ?? false,
          isHidden: () => button()?.closest("[hidden]") != null,
        })
      : null
  )
  if (isDenied) return null
  return createElement(
    Button,
    {
      variant: "ghost",
      "data-action": "table-settings",
      "data-settings-of": id,
      ...(edit === undefined
        ? { disabled: true, "aria-describedby": props.reasonId }
        : {
            "aria-expanded": isOpen,
            onClick: () => openTableSettings(table),
          }),
    },
    createElement(SlidersHorizontal, { size: "1em", "aria-hidden": true }),
    message("action.tableSettings")
  )
}

function TableSettings(
  props: TableSettingsProps & {
    edit: NonNullable<ListChoice["edit"]>
    finalFocus(this: void): HTMLElement | false
    /** The table stands on a tab that is closed now. */
    isHidden(this: void): boolean
  }
): ReactElement {
  const { table, store, edit, problem, onFit, isHidden } = props
  const { message } = useTexts()
  // Вікно зникло (його закрили чи таблиці вже немає) — чекати паузи нічого.
  useEffect(() => edit.save, [edit.save])
  // Закрита вкладка картки лишає таблицю в DOM, а людина її вже не бачить.
  useEffect(() => {
    if (isHidden()) closeTableSettings(table)
  })
  const narrow = useNarrowHint(props)
  const about = (key: MessageKey) => createElement("p", { key }, message(key))
  return createElement(SettingsWindow, {
    name: props.name,
    notice:
      problem?.kind === "not-saved"
        ? createElement(ChoiceNotice, { store, problem })
        : null,
    sections: [
      {
        id: "columns",
        title: message("tableSettings.columns"),
        content: createElement(ColumnsSection, {
          ...props,
          hasHeader: narrow === undefined,
        }),
        about: [
          ...(narrow === undefined ? [] : [about(narrow)]),
          about("columns.usualNote"),
        ],
        actions: createElement(ColumnsActions, {
          onFit: narrow === undefined ? onFit : undefined,
          onReset: edit.reset,
        }),
      },
      {
        id: "look",
        title: message("tableSettings.look"),
        content: createElement(LookSection, {
          ...props,
          hasHeader: narrow === undefined,
        }),
        // Вузька таблиця показує не все, а знімається весь вигляд.
        about: about(
          props.hasDensity
            ? "tableLook.usualNote"
            : "tableLook.usualNoteNoDensity"
        ),
        actions: createElement(ColumnsActions, {
          onFit: undefined,
          onReset: edit.resetLook,
        }),
      },
    ],
    onClose: () => closeTableSettings(table),
    finalFocus: props.finalFocus,
  })
}

/** Телефон повертають і з відкритим вікном: ширина тоді вже інша. */
function useNarrowHint({
  narrowHint,
  area,
}: Pick<TableSettingsProps, "narrowHint" | "area">) {
  const [narrow, setNarrow] = useState(narrowHint)
  useTableSize(area, () => setNarrow(narrowHint()))
  return narrow
}
