import { SlidersHorizontal } from "lucide-react"
import {
  createElement,
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
} from "react"
import { useCanEach } from "simetra/data/react"
import type { MessageKey } from "simetra/ui/model"
import type { ListChoice } from "../list/list-choice"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { shownInput } from "../primitives/dialog"
import { ChoiceNotice } from "./choice-notice"
import {
  ColumnsActions,
  ColumnsSection,
  type ColumnsOfTable,
} from "./columns-section"
import { conditionFocus, FilterSection } from "./filter-section"
import {
  useLiveConditions,
  type FilterOfTable,
  type LiveConditions,
} from "./live-conditions"
import { LookSection, type LookOfTable } from "./look-section"
import {
  chooseSettingsSection,
  closeTableSettings,
  openTableSettings,
  useOpenSettings,
  type OpenedSettings,
  type SettingsTable,
} from "./open-settings"
import { useInSettingsPlace } from "./settings-place"
import { SettingsWindow, type SettingsSection } from "./settings-window"
import { useTableSize } from "./table-cover"

/** What a table tells of the choice a person keeps for it. */
export interface ChoiceOfTable
  extends
    Omit<ColumnsOfTable, "area">,
    Omit<LookOfTable, "area">,
    Pick<ListChoice, "problem"> {
  /** The object that keeps the choice: the right is asked for it. */
  store: string
  /** `undefined` — nothing keeps the choice now: {@link ChoiceNotice} says why. */
  edit: ListChoice["edit"]
  /** The id of the text that says why the button is disabled. */
  reasonId: string
}

export interface TableSettingsProps extends Pick<ColumnsOfTable, "area"> {
  /** The table itself: a stable object, its own in every table of the page. */
  table: SettingsTable
  /** What the table is called in the title of the window. */
  name: string
  /** `undefined` — the table keeps no choice: no «Columns» and no «Look». */
  choice: ChoiceOfTable | undefined
  /** `undefined` — the table has no filter. */
  filter: FilterOfTable | undefined
  /**
   * What a narrow table without a header shows of the columns; `undefined` — the
   * table has its header, so its widths act.
   */
  narrowHint(this: void): MessageKey | undefined
}

/** The settings of one table as its bar sees them. */
export interface TableSettings {
  /**
   * «Settings…»: absent when the person may not keep a choice, disabled while
   * nothing can keep it.
   */
  button: ReactElement | null
  opened: OpenedSettings | undefined
  /** The conditions of the table, edited over it or in the window. */
  live: LiveConditions
  /**
   * The mark of a button of these settings, as `data-settings-of`: the first of
   * them gets the focus when what has opened the window is gone.
   */
  mark: string
}

/**
 * The window with the settings of one table, while it is open, and its button.
 * The window belongs to the table and not to the button: a person without the
 * right to keep a choice still has the filter in it.
 */
export function useTableSettings(props: TableSettingsProps): TableSettings {
  const { table, choice, filter } = props
  const { message } = useTexts()
  const id = useId()
  const buttons = () =>
    [...document.querySelectorAll<HTMLElement>("[data-settings-of]")].filter(
      (one) => one.dataset.settingsOf === id
    )
  const [right] = useCanEach(
    "create",
    choice === undefined ? [] : [{ object: choice.store }]
  )
  const isDenied = right === "denied"
  const edit = isDenied ? undefined : choice?.edit
  const mayOpen = edit !== undefined || filter !== undefined
  const held = useOpenSettings(table)
  const opened = mayOpen ? held : undefined
  const live = useLiveConditions(filter, opened !== undefined)
  // Вікну вже нічого показати: само воно не повернеться, коли вибір оживе.
  useEffect(() => {
    if (!mayOpen) closeTableSettings(table)
  }, [mayOpen, table])
  useEffect(() => () => closeTableSettings(table), [table])
  const windowProps: TableWindowProps | undefined = opened && {
    ...props,
    ...{ edit, opened },
    finalFocus() {
      const { from } = opened.request
      return (from?.isConnected === true ? from : buttons()[0]) ?? false
    },
    isHidden: () => buttons()[0]?.closest("[hidden]") != null,
  }
  useInSettingsPlace(
    windowProps === undefined
      ? null
      : // Інша таблиця — інше вікно: пошук і фокус попередньої їй не належать.
        createElement(TableWindow, { key: id, ...windowProps, live })
  )
  const isOn = opened !== undefined && opened.section !== "filter"
  return {
    opened,
    live,
    mark: id,
    button:
      choice === undefined || isDenied
        ? null
        : createElement(
            Button,
            {
              variant: "ghost",
              "data-action": "table-settings",
              "data-settings-of": id,
              ...(edit === undefined
                ? { disabled: true, "aria-describedby": choice.reasonId }
                : {
                    "aria-expanded": isOn,
                    onClick: () =>
                      openTableSettings(table, {
                        section: isOn ? undefined : "columns",
                        from: buttons().find(
                          (one) => one.dataset.action === "table-settings"
                        ),
                      }),
                  }),
            },
            createElement(SlidersHorizontal, {
              size: "1em",
              "aria-hidden": true,
            }),
            message("action.tableSettings")
          ),
  }
}

/** «Settings…» over a table without a filter, and its window. */
export const TableSettingsButton = (
  props: Omit<TableSettingsProps, "filter">
): ReactElement | null =>
  useTableSettings({ ...props, filter: undefined }).button

interface TableWindowProps extends TableSettingsProps {
  /** What changes the choice; without it the window has the filter alone. */
  edit: ListChoice["edit"]
  opened: OpenedSettings
  finalFocus(this: void): HTMLElement | false
  /** The table stands on a tab that is closed now. */
  isHidden(this: void): boolean
}

function TableWindow(
  props: TableWindowProps & { live: LiveConditions }
): ReactElement {
  const { table, choice, filter, live, edit, area, opened, isHidden } = props
  const { message } = useTexts()
  const save = edit?.save
  // Вікно зникло (його закрили чи таблиці вже немає) — чекати паузи нічого.
  useEffect(() => save, [save])
  // Закрита вкладка картки лишає таблицю в DOM, а людина її вже не бачить.
  useEffect(() => {
    if (isHidden()) closeTableSettings(table)
  })
  const root = useRef<HTMLDivElement | null>(null)
  const { request } = opened
  const startsAt = (fills: boolean) =>
    request.condition === undefined
      ? null
      : conditionFocus(root.current, request.condition, !fills)
  // Вікно вже стоїть: новий натиск веде фокус у ньому. Відкриття веде саме вікно.
  const shownRequest = useRef(request)
  useEffect(() => {
    if (shownRequest.current === request) return
    shownRequest.current = request
    ;(startsAt(false) ?? shownInput(root.current))?.focus()
  })
  const narrow = useNarrowHint(props)
  const hasHeader = narrow === undefined
  const about = (key: MessageKey) => createElement("p", { key }, message(key))
  const sections: SettingsSection[] = []
  if (choice !== undefined && edit !== undefined)
    sections.push(
      {
        id: "columns",
        title: message("tableSettings.columns"),
        content: createElement(ColumnsSection, {
          ...choice,
          ...{ edit, area, hasHeader },
        }),
        about: [
          ...(narrow === undefined ? [] : [about(narrow)]),
          about("columns.usualNote"),
        ],
        actions: createElement(ColumnsActions, {
          onFit: hasHeader ? choice.onFit : undefined,
          onReset: edit.reset,
        }),
      },
      {
        id: "look",
        title: message("tableSettings.look"),
        content: createElement(LookSection, {
          ...choice,
          ...{ edit, area, hasHeader },
        }),
        // Вузька таблиця показує не все, а знімається весь вигляд.
        about: about(
          choice.hasDensity
            ? "tableLook.usualNote"
            : "tableLook.usualNoteNoDensity"
        ),
        actions: createElement(ColumnsActions, {
          onFit: undefined,
          onReset: edit.resetLook,
        }),
      }
    )
  if (filter !== undefined)
    sections.splice(1, 0, {
      id: "filter",
      title: message("action.filter"),
      count:
        filter.filter.size === 0
          ? undefined
          : {
              shown: String(filter.filter.size),
              words: message("filter.inForce", {
                count: String(filter.filter.size),
              }),
            },
      content: createElement(FilterSection, {
        ...{ columns: filter.columns, known: filter.known },
        ...{ titleOf: filter.titleOf, rowScope: filter.rowScope },
        ...{ fields: filter.fields, allFields: filter.allFields },
        mayHaveField: filter.mayHaveField,
        screen: edit?.screen && { ...edit.screen, save: edit.save },
        ...{ live, area, hasHeader },
      }),
      about:
        edit?.screen?.isChanged === true ? about("filter.usualNote") : null,
      actions: createElement(
        Fragment,
        null,
        createElement(
          Button,
          {
            ...{ variant: "ghost", "data-action": "reset-conditions" },
            onClick: live.reset,
          },
          message("action.resetFilter")
        ),
        edit?.screen?.isChanged === true
          ? createElement(
              Button,
              {
                ...{ variant: "ghost", "data-action": "usual-fields" },
                onClick() {
                  // Кнопка зникає: міняти більше нічого.
                  root.current
                    ?.querySelector<HTMLElement>(
                      '[data-action="reset-conditions"]'
                    )
                    ?.focus()
                  edit.screen?.reset()
                },
              },
              message("columns.usual")
            )
          : null
      ),
    })
  return createElement(SettingsWindow, {
    ...{ root, startsAt, sections },
    name: props.name,
    section: opened.section,
    onSection: chooseSettingsSection,
    notice:
      choice?.problem?.kind === "not-saved"
        ? createElement(ChoiceNotice, {
            store: choice.store,
            problem: choice.problem,
          })
        : null,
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
