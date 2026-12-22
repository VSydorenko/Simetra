import {
  type CatalogEntry,
  type RightsRow,
  type RightsSnapshot,
} from "simetra/model"
import {
  SCOPE_KIND_ID,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import type { FakeSource } from "../testing/fake-source"
import { S, org, task } from "./core-support"

/** Знімки прав і каталог з правами для тестів втрати доступу й винятку кореня. */

export const USER = "00000000-0000-4000-8000-0000000000a1"
export const T = "00000000-0000-4000-8000-0000000000b2"

export const taskR: CatalogEntry = { ...task, rights: catalogRights() }
// Корінь виду скоупу: його скоуп — власний id, тож R — id з відповіді.
export const orgRoot: CatalogEntry = {
  ...org,
  rootCreate: true,
  rights: catalogRights(),
}

export const readRow = (
  scope: string,
  over: Partial<RightsRow> = {}
): RightsRow => ({
  level: "scope",
  levelId: null,
  scope,
  container: null,
  object: "task",
  action: "read",
  extent: "any",
  dimensionId: null,
  ...over,
})

export const snapshotOf = (
  rights: RightsRow[],
  scopes: string[] = [S, T],
  userId: string | null = USER
): RightsSnapshot => ({
  userId,
  scopeSets: scopes.map((scope) => ({ scopeKind: SCOPE_KIND_ID, scope })),
  rights,
  members: [],
  heldContainers: [],
  dimensionValues: [],
})

let versions = 0
/** The fake answers this snapshot from now on, with a new `rightsVersion`. */
export function grant(fake: FakeSource, snapshot: RightsSnapshot) {
  fake.rightsSnapshot = snapshot
  fake.rightsVersion = (++versions).toString(16).padStart(64, "0")
}

/** Read rights on both objects in these scopes; the scope sets are theirs. */
export const scopes = (...of: string[]) =>
  snapshotOf(
    of.flatMap((scope) => [
      readRow(scope),
      readRow(scope, { object: "organization" }),
    ]),
    of
  )
