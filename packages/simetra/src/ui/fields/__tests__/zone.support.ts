import { createElement, type ReactNode } from "react"
import { afterAll, beforeAll, expect } from "vitest"
import { clientCatalog } from "../../../data/__tests__/support"
import { CatalogProvider } from "../../catalog"

/** The time zone of the project in the tests of `DateTime`. */
export const KYIV = "Europe/Kyiv"

export const inZone = (child: ReactNode, timezone = KYIV) =>
  createElement(
    CatalogProvider,
    { catalog: { ...clientCatalog(), timezone } },
    child
  )

/**
 * Runs the tests of the file in another zone than the project: a value read in
 * the zone of the environment then shows another day.
 */
export function useProcessZone(zone: string) {
  const before = process.env.TZ
  beforeAll(() => {
    process.env.TZ = zone
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone)
  })
  afterAll(() => {
    if (before === undefined) delete process.env.TZ
    else process.env.TZ = before
  })
}
