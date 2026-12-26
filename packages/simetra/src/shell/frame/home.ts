import { createElement, type ReactElement } from "react"
import type { Frame } from "./define"
import { useSections } from "./hooks"
import { SectionList } from "./links"
import { RecentRecords } from "./record-items"

/**
 * The sections of the menu for the home page, by the same {@link useSections};
 * nothing without a section to show. The title of the page is the application's.
 */
export function HomeSections({ frame }: { frame: Frame }): ReactElement | null {
  const sections = useSections(frame)
  if (sections.length === 0) return null
  return createElement(
    "div",
    { className: "simetra-frame-home", "data-region": "home" },
    sections.map((section) =>
      createElement(SectionList, { key: section.name, section, heading: "h2" })
    )
  )
}

/**
 * The standard home page under the title of the application: the records opened
 * last and the sections, side by side on a wide screen.
 */
export function FrameHome({ frame }: { frame: Frame }): ReactElement {
  return createElement(
    "div",
    { className: "simetra-frame-start" },
    createElement(RecentRecords, { frame }),
    createElement(HomeSections, { frame })
  )
}
