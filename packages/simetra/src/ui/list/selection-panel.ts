import { createElement, type ReactElement } from "react"
import type { UseRowsResult } from "simetra/data/react"
import { offersReadRetry } from "simetra/ui/model"
import { useTexts } from "../messages"
import { CopyCodeButton, RefusalText } from "../refusal"
import { SELECTION_COUNT_WIDTH, SELECTION_PANEL_HEIGHT } from "./geometry"
import { UpdateRequiredLabel } from "./state-cell"

/** What the panel reads from `useRows`. */
export type SelectionPanelView = Pick<
  UseRowsResult,
  | "status"
  | "error"
  | "reason"
  | "hasNewRows"
  | "needsRefresh"
  | "isStale"
  | "refresh"
  | "showNew"
>

function Button(props: { label: string; onClick(): void }) {
  return createElement(
    "button",
    { type: "button", onClick: props.onClick },
    props.label
  )
}

/**
 * The selection panel over a list (P4-D spec §5.1): a slot of fixed height
 * with the view status and its actions. No row counter in M3 (ADR-0091); its
 * slot is kept empty so the counter adds no shift later.
 */
export function SelectionPanel(props: {
  view: SelectionPanelView
}): ReactElement {
  const { view } = props
  const { message } = useTexts()
  const isPurged = view.status === "purged"
  return createElement(
    "div",
    {
      "data-region": "panel",
      style: {
        display: "flex",
        alignItems: "center",
        height: SELECTION_PANEL_HEIGHT,
        overflow: "hidden",
      },
    },
    // Живі регіони стоять у DOM завжди: скринрідер оголошує зміну вмісту
    // наявного регіону, а не щойно вставлений регіон.
    createElement(
      "span",
      { "aria-live": "polite", "data-panel": "status" },
      view.status === "refreshing" ? message("state.refreshing") : null,
      view.status === "error" && view.error !== undefined
        ? createElement(
            "span",
            { "data-error": view.error.code },
            createElement(RefusalText, { error: view.error })
          )
        : null
    ),
    view.status === "error" && view.error !== undefined
      ? createElement(CopyCodeButton, { code: view.error.code })
      : null,
    offersReadRetry(view)
      ? createElement(Button, {
          label: message("action.retry"),
          onClick: view.refresh,
        })
      : null,
    !isPurged && view.hasNewRows
      ? createElement(Button, {
          label: message("action.showNew"),
          onClick: view.showNew,
        })
      : null,
    !isPurged && view.needsRefresh
      ? createElement(Button, {
          label: message("action.refreshList"),
          onClick: view.refresh,
        })
      : null,
    // `isStale` хука — несумісний клієнт
    // (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»),
    // не застарілість рядка: застарілий рядок показує власна комірка стану.
    view.isStale ? createElement(UpdateRequiredLabel) : null,
    createElement(
      "span",
      {
        "aria-live": "assertive",
        "data-panel": "security",
        "data-reason": isPurged ? view.reason : undefined,
      },
      isPurged ? message("state.purged") : null
    ),
    isPurged
      ? createElement(Button, {
          label: message("action.reloadPage"),
          // Виняток безпеки скидає стан сторінки цілком: перезавантаження —
          // єдина дія, що не лишає в пам'яті нічого від попередньої сесії.
          onClick: () => window.location.reload(),
        })
      : null,
    // Шов #206: місце лічильника — порожнє, але тієї самої ширини.
    createElement("span", {
      "data-slot": "count",
      style: {
        marginInlineStart: "auto",
        flex: "none",
        width: SELECTION_COUNT_WIDTH,
      },
    })
  )
}
