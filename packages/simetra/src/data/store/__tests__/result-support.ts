import { expect } from "vitest"
import type { CatalogEntry, RightsRow, RightsSnapshot } from "simetra/model"
import {
  OBJECT_ID,
  catalogEntryAttribute,
  catalogEntryRegister,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import type { CoreSession } from "../core"
import type { ResultHandle } from "../subsets"
import type { ResultSnapshot, ResultSpec } from "../result-view"
import type { FakeSource } from "../testing/fake-source"
import type { ViewSpec } from "../types"
import { S, TASK, key, org, settle, setup, task } from "./core-support"
import { hasOwnDuty } from "./o3"
import { T, grant, readRow, snapshotOf } from "./rights-support"

/** Вигляд результату над фейковим сервером: один регістр, один знімок прав. */

export const STOCK = "AccumulationRegister.Stock"
const REGISTER = catalogEntryRegister()
export const stock = REGISTER

/** Той самий регістр, чиї рухи ще називають задачу. */
export const named = catalogEntryRegister({
  movements: {
    ...REGISTER.movements!,
    columns: [
      ...REGISTER.movements!.columns,
      catalogEntryAttribute({
        ...{ name: "task", column: "task_id", type: "Ref", required: false },
        ref: { object: OBJECT_ID, constraint: "stock_task_id_fkey" },
      }),
    ],
  },
})

export const recorder = (n: number) => ({
  type: "Document.Doc",
  id: key(n),
})

/** Рух документа `n`; `hours` відрізняє старі рядки від нових. */
export const movement = (n: number, hours: string) => ({
  ...{ org: S, recorder: recorder(n), lineNumber: 1 },
  hours,
})

const taskR: CatalogEntry = { ...task, rights: catalogRights() }

/** Права на задачі ті самі в кожному знімку: об'єкт прав не втрачає. */
export const rightsOf = (...extra: RightsRow[]): RightsSnapshot =>
  snapshotOf([readRow(S), readRow(T), ...extra])
export const stockRow = () => readRow(S, { object: "stock" })

export function harness(options: Parameters<typeof setup>[0] = {}) {
  const h = setup({
    ...{ rightsSnapshot: true, objects: [taskR, org] },
    ...{ registers: [stock], now: () => Date.now() },
    ...options,
  })
  grant(h.fake, rightsOf(stockRow()))
  h.fake.setRegisterRows(STOCK, "movements", [movement(1, "10")])
  return h
}

export const movements = (over: Partial<ResultSpec> = {}): ResultSpec => ({
  kind: "result",
  ...{ object: STOCK, source: "movements", limit: 10 },
  ...over,
})

export const card = (n: number): ViewSpec => ({
  kind: "card",
  object: TASK,
  key: key(n),
})

export function watchResult(handle: ResultHandle) {
  const seen: ResultSnapshot[] = []
  const unsubscribe = handle.subscribe(() => seen.push(handle.getSnapshot()))
  return { seen, unsubscribe }
}

export const hours = (snapshot: Pick<ResultSnapshot, "rows">) =>
  snapshot.rows.map((row) => row.values.hours)

/** Інший знімок сервера: рядок регістра зник, права об'єктів не змінились. */
export async function loseRows(core: CoreSession, fake: FakeSource) {
  fake.setRegisterRows(STOCK, "movements", [])
  grant(fake, rightsOf())
  core.requestRights()
  await settle()
}

/** Видимий результат має політ, чергу, вимогу чи строк. */
export function expectDuty({ inspect }: ReturnType<typeof harness>) {
  const states = inspect.sync().filter(({ target }) => target.kind === "result")
  expect(states).not.toHaveLength(0)
  for (const state of states) expect(hasOwnDuty(state)).toBe(true)
}
