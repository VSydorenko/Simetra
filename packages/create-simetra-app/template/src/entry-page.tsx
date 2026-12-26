import type { ReactNode } from "react"
import { useTexts } from "simetra/ui"
import { frame } from "./frame"

/** Назва застосунку, якою її каже й меню рамки. */
export function ApplicationName() {
  const { title, name } = frame.application
  return useTexts().title("application", title, name)
}

/** Сторінка без рамки: вхід і запрошення, назва застосунку над формою. */
export function EntryPage({
  region,
  children,
}: {
  region?: string
  children: ReactNode
}) {
  return (
    <main data-region={region} className="app-entry">
      <h1>
        <ApplicationName />
      </h1>
      {children}
    </main>
  )
}
