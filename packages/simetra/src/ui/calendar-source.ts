import type { ComponentType } from "react"

/** What a date field gives its calendar. */
export interface CalendarProps {
  /** The chosen day, `YYYY-MM-DD`; `undefined` — none. */
  readonly value: string | undefined
  /** The language of the month, the days and the first day of the week. */
  readonly locale: string
  /** The time zone of the project: it says what day «today» is. */
  readonly timezone: string
  /** The accessible names. */
  readonly label: string
  readonly previous: string
  readonly next: string
  /** The person chose a day, `YYYY-MM-DD`. */
  readonly onPick: (this: void, day: string) => void
}

/** The module of `simetra/ui/calendar`, or one of your own of the same form. */
export interface CalendarModule {
  /** Takes the focus when it appears. */
  readonly Calendar: ComponentType<CalendarProps>
}

/** Loads the calendar: `() => import("simetra/ui/calendar")`. */
export type CalendarSource = () => Promise<CalendarModule>
