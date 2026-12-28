import { createContext, createElement, useContext, type ReactNode } from "react"
import type { ReportChoice } from "simetra/data/react"
import { UnsavedScreensProvider } from "./unsaved"

/**
 * What moves away: `link` — a link or a redirect, a host may repeat it by
 * itself; `history` — «Back» or «Forward», repeated only when the user
 * chooses to leave. The browser rolls a stopped one back asynchronously: a
 * repeat before that would cost the guard of the next move.
 */
export type ExitBy = "link" | "history"

/**
 * Repeats a stopped move, at most once. Call it without an argument when the
 * user agreed to leave: whatever the screen still holds may go. `"saved"` —
 * the screen repeats the move by itself, because nothing is at risk any more:
 * nobody agreed to lose an edit made after that, so this guard is asked again
 * while the exit waits for another one.
 */
export type ProceedExit = (why?: "saved") => void

/** A mounted host's answer to a move away from its record. */
export interface ExitGuard {
  /**
   * Whether a move inside the application may go on, answered at once:
   * `stay` stops it, and the guard keeps `proceed` to repeat the move later,
   * at most once. The next move replaces it. The repeated move asks the other
   * guards, and goes when none of them objects; a guard whose user agreed to
   * leave is not asked about that move again.
   */
  inApp(proceed: ProceedExit, by: ExitBy): "leave" | "stay"
  /** Whether the browser should ask before the tab closes or reloads. */
  unload(): boolean
}

/** How {@link NavigationAdapter.openCard} opens the card. */
export interface OpenCardOptions {
  replace?: boolean
  /**
   * The user asks for the page: the card opens there even when the object opens
   * in a window.
   */
  page?: boolean
  /**
   * For a move the user did not start: the card is loaded first, the screen
   * stays in use meanwhile, and the move happens only if this still says `true`
   * right before it.
   */
  still?(): boolean
}

/** The saved record a new one is filled from; never a part of an address. */
export interface NewCardSource {
  /** The user who chose it: for another one it is dropped. */
  readonly subject: string
  /** `"<kind>.<name>"`, one of `basedOn` of the new record. */
  readonly object: string
  readonly key: string
  /** The scope of the source; the new record goes into it when it has the same kind of scope. */
  readonly scope?: string | undefined
}

/** What a new record opens with. */
export interface NewCardOptions {
  /** A folder, not an item; the kind of a saved record never changes. */
  readonly folder?: boolean | undefined
  /** The key of the folder it goes into. */
  readonly parent?: string | undefined
  readonly source?: NewCardSource | undefined
}

/** What a report is opened with from another place; never a part of an address. */
export interface OpenReportStart {
  /** The user the settings belong to: for another one they are dropped. */
  readonly subject: string
  readonly choice: ReportChoice
  /** Forms the report at once. */
  readonly form?: boolean | undefined
  /**
   * Opened from a cell of another report: such pages leave «Open» first, and the
   * menu of the application does not lead to them.
   */
  readonly derived?: boolean | undefined
}

/**
 * Шов між T5 і маршрутизатором: T5 не знає TanStack Router, адаптер дає T6.
 * `object` — логічне ім'я об'єкта, `key` — ключ рядка.
 */
export interface NavigationAdapter {
  /**
   * Opens the card of the row `key` of `object`; `replace` — in the place of
   * the current history entry, so «Back» does not return to it.
   */
  openCard(object: string, key: string, options?: OpenCardOptions): void
  /**
   * What opens the card of a new record of `object`; `undefined` — the
   * application has no such route, so no host offers to create one.
   */
  newCard(object: string, options?: NewCardOptions): (() => void) | undefined
  /**
   * What opens the list of `object`, with the address the person left it with;
   * `undefined` — the application has no such route, so no host offers it.
   */
  list(object: string): (() => void) | undefined
  /**
   * What opens `report` (`"Report.<name>"`) as a page of its own beside those
   * already open; `undefined` — the application has no such route, so no host
   * offers it.
   */
  openReport(report: string): ((start: OpenReportStart) => void) | undefined
  /**
   * Asks `guard` before every move away while the calling component is
   * mounted; of several guards, the one mounted last is asked first, and a move
   * goes only when none objects. Unmounting forgets a move the guard stopped. A
   * hook; pass the same `guard` object on every render.
   */
  useExitGuard(guard: ExitGuard): void
  /**
   * Asks every mounted guard, as {@link NavigationAdapter.useExitGuard} says,
   * before an exit that is not a navigation, such as a sign-out: `proceed` runs
   * once, when no guard objects. It may run at once, after a save, after the
   * answer of the user, or never. The next exit of any kind, a navigation too,
   * replaces one that still waits.
   */
  leave(proceed: () => void): void
  /**
   * Whether the page on the screen is being left: a page with another path is
   * loading, and this one is still shown. `false` when only the search, the
   * hash or the record over a list changes, and before the first page is shown.
   * A hook; what is entered while it is `true` would be lost.
   */
  useLeaving(): boolean
}

// Немає типового адаптера: хост без навігації — помилка збірки застосунку,
// а не мовчазний «нічого не відкривається».
const NavigationContext = createContext<NavigationAdapter | null>(null)

// Ці методи з'явилися пізніше за решту: тип цього не пустить, а адаптер,
// зібраний раніше, впав би без пояснення.
const REQUIRED = {
  openReport:
    "The menu of a cell of a report opens the report again with other settings, and only the adapter knows its route. " +
    "Use routerNavigation of simetra/shell, or add openReport(report) to your NavigationAdapter: return a function that opens the page of the report, or undefined without such a page. ",
  leave:
    "Sign-out asks every screen with unsaved edits first, and only the adapter knows them. " +
    "Use routerNavigation of simetra/shell, or add leave(proceed) to your NavigationAdapter: ask each guard of useExitGuard and call proceed when none objects. ",
  useLeaving:
    "A card takes no input while its page is being left, and only the adapter knows it. " +
    "Use routerNavigation of simetra/shell, or add the hook useLeaving() to your NavigationAdapter: return true while a page with another path is loading and the old one is shown. ",
} as const

function checkAdapter(adapter: NavigationAdapter): void {
  for (const method of Object.keys(REQUIRED) as (keyof typeof REQUIRED)[])
    if (typeof adapter[method] !== "function")
      throw new TypeError(
        `NavigationProvider: the navigation adapter has no ${method}. ` +
          REQUIRED[method] +
          "(ui.navigation-method-missing)"
      )
}

/** Provides the router adapter to T5 hosts; throws for one without a method. */
export function NavigationProvider(props: {
  adapter: NavigationAdapter
  children?: ReactNode
}) {
  checkAdapter(props.adapter)
  return createElement(
    NavigationContext.Provider,
    { value: props.adapter },
    createElement(UnsavedScreensProvider, null, props.children)
  )
}

/** The current adapter; throws `Error` without a `NavigationProvider`. */
export function useNavigation(): NavigationAdapter {
  const adapter = useContext(NavigationContext)
  if (adapter === null) {
    throw new Error("useNavigation requires a NavigationProvider")
  }
  return adapter
}
