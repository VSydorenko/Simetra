import type {
  CardSnapshot,
  Mutation,
  MutationResult,
  MutationStatus,
  RowView,
  WritableAnswer,
} from "simetra/data"
import type { CommandError } from "simetra/model"
import { DataError, what } from "../../../data/errors"
import { trackedMutation } from "../../../data/store/mutation-status"
import type { FormBase, FormContent } from "simetra/ui/model"

// Фейкові порти контролера форми: видно, які дії мутації він кличе й коли
// тримає читача. Правил контролера тут немає.

export const KEY = "00000000-0000-4000-8000-000000000001"

type Values = Record<string, unknown>
export const SERVER: Values = { title: "server", notes: "server notes" }

export const live = (version: number, values: Values = SERVER): RowView => ({
  key: KEY,
  state: "synced",
  stale: false,
  version,
  values,
  staleFields: [],
  fields: {},
})
export const HIDDEN: RowView = { key: KEY, state: "hidden" }
export const REMOVED: RowView = { key: KEY, state: "removed" }

type Section = CardSnapshot["tabularSections"][string]
type Lines = Section["lines"]

/** ТЧ картки, яку читач віддав. */
export const section = (lines: Lines = [], complete = true): Section => ({
  lines,
  complete,
  ownerState: "synced",
})

/**
 * Картка, чий читач бере й ТЧ об'єкта: як у ядрі, її запис є в кожному знімку,
 * доки доступ не відкликано; повна вона лише над живим рядком.
 */
export const snapshot = (
  row: RowView | undefined,
  patch: Partial<CardSnapshot> = {}
): CardSnapshot => {
  const version =
    row !== undefined && "version" in row ? row.version : undefined
  const answer: WritableAnswer = version === undefined ? "hidden" : "ok"
  return {
    row,
    tabularSections: { lines: section([], version !== undefined) },
    version,
    writable: answer,
    fieldWritable: () => answer,
    editable: answer === "ok",
    status: "ready",
    needsRefresh: false,
    isStale: false,
    ...patch,
  }
}

export const PURGED = snapshot(undefined, {
  status: "purged",
  reason: "signed-out",
  tabularSections: {},
})

export function fakeReader() {
  let now = snapshot(live(1))
  let full = false
  const listeners = new Set<() => void>()
  return {
    object: "Catalog.Task",
    getSnapshot: () => now,
    subscribe(listener: () => void) {
      if (full) throw new DataError("data.views-limit", what`full`)
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    /** Межа виглядів: `true` — тримати картку ніде. */
    full: (value: boolean) => void (full = value),
    now: () => ({ row: now.row, purged: now.status === "purged" }),
    /** Міняє знімок, як ядро: спершу знімок, далі слухачі. */
    show(next: CardSnapshot) {
      now = next
      for (const listener of [...listeners]) listener()
    },
    /** Міняє знімок без сповіщення. */
    set(next: CardSnapshot) {
      now = next
    },
    held: () => listeners.size,
  }
}

export interface Attempt {
  readonly values: Values
  /** Рядки ТЧ спроби; `undefined` — вона їх не несе. */
  readonly lines: FormContent["tabularSections"]
  readonly base: FormBase
  readonly mutation: Mutation
  /** Дії цієї мутації, які хтось покликав, за порядком. */
  readonly acted: string[]
  refuse(
    state: "failed" | "conflict" | "unknown",
    error: CommandError
  ): Promise<void>
  succeed(version?: number, versionEpoch?: string): Promise<void>
  /** Успіх без ключа рядка. */
  succeedKeyless(): Promise<void>
}

export function fakeWriter() {
  const attempts: Attempt[] = []
  /** Порядок викликів порту й дій мутацій. */
  const order: string[] = []
  return {
    attempts,
    order,
    update(content: FormContent, base: FormBase): Mutation {
      const id = `m${attempts.length + 1}`
      order.push(`update ${id}`)
      const listeners = new Set<() => void>()
      let status: MutationStatus = { id, state: "pending", cancel: undefined }
      let settle: (result: MutationResult) => void = () => {}
      const settled = new Promise<MutationResult>((resolve) => {
        settle = resolve
      })
      const put = (next: MutationStatus) => {
        status = next
        for (const listener of [...listeners]) listener()
      }
      const acted: string[] = []
      const act = (name: string, from: () => MutationStatus["state"]) => {
        const state = from()
        return () => {
          acted.push(name)
          order.push(`${name} ${id}`)
          if (status.state !== state) return false
          put({
            id,
            state: "settled",
            result: { ok: false, error: { code: "command.busy" } },
          } as MutationStatus)
          return true
        }
      }
      const mutation = trackedMutation(id, settled, {
        status: () => status,
        subscribe(listener) {
          listeners.add(listener)
          return () => void listeners.delete(listener)
        },
      })
      attempts.push({
        values: { ...content.values },
        lines: content.tabularSections,
        base,
        mutation,
        acted,
        async refuse(state, error) {
          const at = () => state
          put({
            id,
            state,
            error,
            ...(state === "failed" ? { retry: () => undefined } : {}),
            ...(state === "conflict" ? { overwrite: undefined } : {}),
            ...(state === "unknown"
              ? { dismiss: act("dismiss", at) }
              : { cancel: act("cancel", at) }),
          } as MutationStatus)
          settle({ ok: false, error } as MutationResult)
          await settled
        },
        async succeedKeyless() {
          const result = {
            ok: true,
            rows: [undefined],
            writtenVersions: [undefined],
          } as unknown as MutationResult
          put({ id, state: "settled", result } as MutationStatus)
          settle(result)
          await settled
        },
        async succeed(version, versionEpoch) {
          const result = {
            ok: true,
            key: KEY,
            rows: [],
            writtenVersions: version === undefined ? [] : [version],
            ...(versionEpoch === undefined ? {} : { versionEpoch }),
          } as unknown as MutationResult
          put({ id, state: "settled", result } as MutationStatus)
          settle(result)
          await settled
        },
      })
      return mutation
    },
  }
}
