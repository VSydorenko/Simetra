import { Check } from "lucide-react"
import {
  createElement,
  useId,
  useRef,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react"
import { useCan } from "simetra/data/react"
import { periodDates, reportName } from "simetra/model"
import { useTimeZone } from "../catalog"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Select } from "../primitives/select"
import { PeriodPicker } from "../result/period-picker"
import { OwnVariantDialogs } from "./own-variant-dialogs"
import { QuickFilters } from "./quick-filters"
import { SettingsWindow } from "./settings/settings-window"
import type { ReportScreen } from "./use-report-screen"

export interface ReportFrameProps {
  screen: ReportScreen
  /** Where the quick settings stand; by default as the report declares. */
  quick?: "panel" | "strip"
  /**
   * The report stands among other things, as on a card: it is as high as its
   * numbers up to a limit, then the sheet scrolls inside. Without it the frame
   * fills a column of a known height.
   */
  part?: boolean
  /** The id of the element that names the report; without it, its title. */
  "aria-labelledby"?: string
  /** `ReportBar`, then `ReportBody` with the rest. */
  children?: ReactNode
}

/** The place of a report: its parts take their look from it. */
export function ReportFrame(props: ReportFrameProps): ReactElement {
  const { entry, name, report, settings, own, probe } = props.screen
  const labelledby = props["aria-labelledby"]
  return createElement(
    "section",
    {
      className: "simetra-report",
      "data-region": "report",
      "data-status": report.status,
      "data-quick": props.quick ?? entry.quickSettings,
      "data-part": props.part === true ? "" : undefined,
      ...(labelledby === undefined
        ? { "aria-label": name }
        : { "aria-labelledby": labelledby }),
    },
    probe,
    props.children,
    createElement(OwnVariantDialogs, { own }),
    settings.isOpen
      ? createElement(SettingsWindow, {
          ...{ screen: props.screen, start: settings.start },
          onClose: settings.close,
        })
      : null
  )
}

/** The quick settings and the numbers: beside each other in a panel. */
export const ReportBody = (props: { children?: ReactNode }): ReactElement =>
  createElement("div", { className: "simetra-report__main" }, props.children)

/** The variant in a list, «Form» and «Settings…»; `children` stand after them. */
export function ReportBar(props: {
  screen: ReportScreen
  /** What stands first, such as the heading of the page. */
  heading?: ReactNode
  children?: ReactNode
}): ReactElement {
  const { variants, current, chooseVariant, form, stoppedBy } = props.screen
  const { message } = useTexts()
  const variantLabel = useId()
  return createElement(
    "header",
    { className: "simetra-report__top" },
    props.heading,
    createElement(
      "div",
      { className: "simetra-report__variant" },
      createElement(
        "span",
        { id: variantLabel, className: "simetra-hidden-text" },
        message("report.variant")
      ),
      createElement(Select, {
        "aria-labelledby": variantLabel,
        options: variants,
        value: current,
        onChange: chooseVariant,
      })
    ),
    createElement(
      Button,
      {
        ...{ variant: "primary", "data-action": "form", onClick: form },
        ...{ disabled: stoppedBy !== undefined, "aria-describedby": stoppedBy },
      },
      message("report.form")
    ),
    createElement(SettingsButton, { screen: props.screen }),
    props.children
  )
}

/** Чинна й тоді, коли звіт стоїть: причину прибирають саме в налаштуваннях. */
function SettingsButton({ screen }: { screen: ReportScreen }) {
  const { message } = useTexts()
  const right = useCan("use", reportName(screen.entry))
  // Формувати не можна — то й налаштовувати нічого.
  if (right === "denied" || right === "awaiting-snapshot") return null
  return createElement(
    Button,
    {
      "data-action": "settings",
      onClick: () => screen.settings.open(),
    },
    message("report.settings")
  )
}

/** The variants of a panel, the period and the filters of the screen. */
export function ReportQuick(props: { screen: ReportScreen }): ReactElement {
  const { screen } = props
  const { report, choice, choices, periodReady } = screen
  const { settings } = choice
  const { message } = useTexts()
  const timezone = useTimeZone()
  return createElement(
    "div",
    { className: "simetra-report__quick", "data-region": "quick-settings" },
    createElement(VariantList, { screen }),
    createElement(PeriodPicker, {
      key: choices,
      label: message("report.period"),
      value: settings.period,
      resolved: periodDates(
        settings.period,
        timezone,
        new Date().toISOString()
      ),
      onChange: (period) =>
        report.choose({ ...choice, settings: { ...settings, period } }),
      onReady: periodReady,
    }),
    createElement(QuickFilters, { screen })
  )
}

/** Перелік варіантів у панелі: поточний позначено. */
function VariantList(props: { screen: ReportScreen }): ReactElement {
  const { variants, current, chooseVariant } = props.screen
  const { message } = useTexts()
  const labelId = useId()
  const list = useRef<HTMLDivElement>(null)
  // Стрілки ведуть фокус, а вибирає натиск: вибір варіанта формує звіт.
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (step === undefined) return
    event.preventDefault()
    const buttons = [...(list.current?.querySelectorAll("button") ?? [])]
    const at = buttons.findIndex((one) => one === document.activeElement)
    buttons[at + step]?.focus()
  }
  return createElement(
    "div",
    {
      ref: list,
      role: "group",
      "aria-labelledby": labelId,
      className: "simetra-report__variants",
      onKeyDown,
    },
    createElement(
      "h2",
      { id: labelId, className: "simetra-report__label" },
      message("report.variant")
    ),
    variants.flatMap(({ value, label, group }, i) => [
      group === undefined || group === variants[i - 1]?.group
        ? null
        : createElement(
            "h3",
            { key: `group ${group}`, className: "simetra-report__label" },
            group
          ),
      createElement(
        "button",
        {
          key: value,
          type: "button",
          className: "simetra-report__choice",
          "aria-pressed": value === current,
          "data-variant-id": value,
          onClick: () => chooseVariant(value),
        },
        createElement("span", null, label),
        value === current
          ? createElement(Check, { size: "1em", "aria-hidden": true })
          : null
      ),
    ])
  )
}
