/**
 * The calendar of the date fields over `react-aria-components`. A separate
 * entry: an application gives it to `simetraApp` or `CatalogProvider` as
 * `calendar: () => import("simetra/ui/calendar")`, and only then needs the
 * packages `react-aria-components` and `@internationalized/date`.
 */
import { parseDate, today } from "@internationalized/date"
import { createElement, useContext, type ReactElement } from "react"
import {
  Button,
  CalendarCell,
  CalendarGrid,
  CalendarStateContext,
  Calendar as AriaCalendar,
  Heading,
  I18nProvider,
} from "react-aria-components"
import type { CalendarProps } from "simetra/ui"

/** Дні місяця, де «сьогодні» — день поясу проєкту. */
function Days({ timezone }: { timezone: string }): ReactElement {
  const state = useContext(CalendarStateContext)
  // Пояс бібліотека бере з браузера, коли значення — день без поясу. Лише
  // полем: сітка й клітинки тримають свої дані за тим самим об'єктом стану.
  if (state !== null) Object.assign(state, { timeZone: timezone })
  return createElement(CalendarGrid, {
    className: "simetra-calendar__grid",
    children: (date) =>
      createElement(CalendarCell, { date, className: "simetra-calendar__day" }),
  })
}

export function Calendar(props: CalendarProps): ReactElement {
  const { value, locale, timezone, label, previous, next, onPick } = props
  return createElement(I18nProvider, {
    locale,
    children: createElement(
      AriaCalendar,
      {
        className: "simetra-calendar",
        "aria-label": label,
        autoFocus: true,
        value: value === undefined ? null : parseDate(value),
        defaultFocusedValue:
          value === undefined ? today(timezone) : parseDate(value),
        onChange: (day) => onPick(day.toString()),
      },
      createElement(
        "div",
        { className: "simetra-calendar__head" },
        createElement(
          Button,
          {
            slot: "previous",
            className: "simetra-button",
            "aria-label": previous,
          },
          "‹"
        ),
        createElement(Heading, { className: "simetra-calendar__month" }),
        createElement(
          Button,
          { slot: "next", className: "simetra-button", "aria-label": next },
          "›"
        )
      ),
      createElement(Days, { timezone })
    ),
  })
}
