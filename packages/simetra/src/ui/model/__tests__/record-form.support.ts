import type {
  Mutation,
  MutationResult,
  MutationStatus,
  RegisterWriteOperation,
} from "simetra/data"
import {
  standardElementId,
  type CatalogEntryRegister,
  type CommandError,
} from "simetra/model"
import {
  createRecordForm,
  type RecordFormState,
  type RecordRights,
  type RecordTarget,
  type RecordView,
} from "simetra/ui/model"
import { registerPackage } from "../../../data/store/command-package"
import { trackedMutation } from "../../../data/store/mutation-status"
import {
  KERNEL_HASH,
  RECORDS_ID,
  catalogEntryRecords,
  registerColumn,
} from "../../../model/runtime/__tests__/entries"

// Форма запису регістра над фейковими портами: видно, що вона шле, які ключі
// просить читати й що показує. Правил форми тут немає.

export type Values = Readonly<Record<string, unknown>>

const ORG = registerColumn("org", "org_col")
const GOODS = registerColumn("goods", "goods_col", { type: "String" })
const PERIOD = registerColumn("period", "period_col", {
  id: standardElementId(RECORDS_ID, { logicalName: "period" }),
  type: "DateTime",
})
const PRICE = registerColumn("price", "price_col", {
  ...{ type: "Numeric", scale: 2 },
})
const NOTE = registerColumn("note", "note_col", { type: "String" })

/** Місячні ціни товару в організації. */
export const PRICES = catalogEntryRecords({
  periodicity: "Month",
  fields: [
    { ...GOODS, role: "dimension" },
    { ...PRICE, role: "resource" },
    { ...NOTE, role: "attribute" },
  ],
  records: {
    columns: [PERIOD, ORG, GOODS, PRICE, NOTE],
    key: ["org_col", "goods_col", "period_col"],
  },
  kernelHash: KERNEL_HASH,
})

/** Регістр без полів: сам запис і є фактом. */
export const FLAGS = catalogEntryRecords({
  fields: [{ ...GOODS, role: "dimension" }],
  records: { columns: [ORG, GOODS], key: ["org_col", "goods_col"] },
  kernelHash: KERNEL_HASH,
})

export const S = "00000000-0000-4000-8000-0000000000aa"
export const NOVEMBER = "2026-11-01T00:00:00.000000Z"
export const DECEMBER = "2026-12-01T00:00:00.000000Z"
export const KEY: Values = { org: S, goods: "tea", period: NOVEMBER }
export const row = (over: Values = {}): Values => ({
  ...{ ...KEY, price: "10.00", note: "bank" },
  ...over,
})

/** Початок грудня, як його дає `periodStart`: без частки, яку має база. */
export const DECEMBER_START = "2026-12-01T00:00:00Z"
/** Мить, чий крок у поясі проєкту починається пізніше за неї саму. */
export const BEFORE_ITS_STEP = "2026-11-30T23:30:00Z"

const monthStart = (moment: string) => {
  if (moment === BEFORE_ITS_STEP) return DECEMBER_START
  return /^\d{4}-\d\d-\d\d/.test(moment)
    ? `${moment.slice(0, 8)}01T00:00:00Z`
    : undefined
}

export const ready = (values: Values | null): RecordView => ({
  status: "ready",
  isUnconfirmed: false,
  rows: values === null ? [] : [{ values }],
})
export const unconfirmed = (values: Values | null): RecordView => ({
  ...ready(values),
  isUnconfirmed: true,
})
export const failed = (code: CommandError["code"]): RecordView => ({
  ...{ status: "error", isUnconfirmed: true, rows: [], error: { code } },
})

export interface Attempt {
  readonly operations: readonly RegisterWriteOperation[]
  ok(): Promise<void>
  refuse(
    state: "failed" | "conflict" | "unknown",
    error?: Partial<CommandError>
  ): Promise<void>
}

const CODES = {
  failed: "command.constraint",
  conflict: "command.conflict",
  unknown: "command.unavailable",
} as const

export function opened(
  options: {
    readonly register?: CatalogEntryRegister
    readonly target?: RecordTarget
    readonly rights?: RecordRights
  } = {}
) {
  const register = options.register ?? PRICES
  const attempts: Attempt[] = []
  const port: { throws?: Error; during?: () => void } = {}

  function write(operations: readonly RegisterWriteOperation[]): Mutation {
    port.during?.()
    if (port.throws !== undefined) throw port.throws
    // Справжній пакувальник: хибна форма операції кидає тут, а не в людини.
    registerPackage(register, operations)
    const id = `m${attempts.length + 1}`
    let status: MutationStatus = { id, state: "pending", cancel: undefined }
    let settle: (result: MutationResult) => void = () => {}
    const settled = new Promise<MutationResult>((resolve) => {
      settle = resolve
    })
    const end = async (next: MutationStatus, result: MutationResult) => {
      status = next
      settle(result)
      await settled
      await Promise.resolve()
    }
    attempts.push({
      operations,
      ok: () => {
        const result = { ok: true, rows: [undefined] } as never
        return end({ id, state: "settled", result }, result)
      },
      refuse: (state, over = {}) => {
        const error = {
          ...{ code: CODES[state] },
          ...{ fate: state === "unknown" ? "unknown" : "not_applied" },
          ...(state === "conflict"
            ? { object: { kind: register.kind, name: register.name } }
            : {}),
          ...over,
        } as CommandError
        return end({ id, state, error } as never, { ok: false, error })
      },
    })
    return trackedMutation(id, settled, {
      status: () => status,
      subscribe: () => () => {},
    })
  }

  const form = createRecordForm({
    ...{ register, write, periodStart: monthStart },
    target: options.target ?? { key: KEY },
    rights: options.rights ?? { read: true, write: true },
  })
  const states: string[] = []
  form.subscribe(() => states.push(form.getState().state))
  /** Вигляд ключа за місцем у `reads`. */
  const read = (view: RecordView, at = 0) => {
    const key = form.getState().reads[at]
    if (key === undefined) throw new Error(`no view ${at} is asked for`)
    form.read(key, view)
  }
  return {
    ...{ form, attempts, port, states, read },
    now: () => form.getState(),
    /** Стан, у якому форма мусить бути: інакше тест про інше. */
    in<S extends RecordFormState["state"]>(state: S) {
      const now = form.getState()
      if (now.state !== state)
        throw new Error(`the form is ${now.state}, not ${state}`)
      return now as Extract<RecordFormState, { state: S }>
    },
    last: () => attempts.at(-1)!,
    sent: () => attempts.at(-1)?.operations,
  }
}

/** Відкритий запис із показаним рядком. */
export function shown(
  values: Values = row(),
  options: Parameters<typeof opened>[0] = {}
) {
  const h = opened(options)
  h.read(ready(values))
  return h
}
