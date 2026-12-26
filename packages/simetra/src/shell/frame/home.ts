import { createElement, type ReactElement } from "react"
import type { Frame } from "./define"
import { useSections } from "./hooks"
import { SectionList } from "./links"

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
