import type { MetadataRef } from "../schemas/metadata-ref"
import type { ObjectOperation, Operation } from "./operation"
import type { ReadQuery, ReadResultOf } from "./read"

/**
 * The input of a phase a `beforeWrite` hook may change. Без `id` і `mark`:
 * хук не перенаправляє операцію на інший рядок, а позначку бачить у
 * `ctx.mark`.
 */
export interface Draft<E> {
  values?: Partial<E>
  /** Whole section arrays of the operation; `deleteIds` is not part of the draft. */
  tabularSections?: Record<string, Record<string, unknown>[]>
  /**
   * Prefix of the automatic number of the root row of the phase. Accepted
   * only in the draft of `create`/`update` of an object with `numbering`;
   * on any other object the key is refused like an unknown one. An invalid
   * prefix is refused with `command.invalid` `reason: "number-prefix"`.
   */
  numberPrefix?: string
}

/** What a hook sees and may do within its phase (P4 spec §6.9). */
export interface HookContext {
  readonly object: MetadataRef
  readonly id: string
  /** The operation of the phase, not the action of the command context. */
  readonly action: ObjectOperation
  readonly isNew: boolean
  readonly mark?: boolean
  /** Data shared by the hooks of one phase. */
  readonly additionalProperties: Map<string, unknown>
  readonly user: string
  readonly act?: { sub: string }
  run(operation: Operation): Promise<Record<string, unknown>>
  read<Q extends ReadQuery>(query: Q): Promise<ReadResultOf<Q>>
  reject(code: string, path?: string): never
  afterCommit(fn: () => unknown): void
}

/**
 * Hooks of one object, keyed by 1C write events (P4 spec Рт20). Методи, а
 * не властивості-функції: так модуль типу сутності вкладається в мапу
 * `ObjectModule<object>` host-а.
 */
export interface ObjectModule<E extends object = Record<string, unknown>> {
  beforeWrite?(args: {
    ctx: HookContext
    draft: Draft<E>
  }): Draft<E> | Promise<Draft<E>>
  onWrite?(args: { ctx: HookContext; row: E }): void | Promise<void>
  /** Проведення документа (спека документа §5.5). */
  posting?(args: { ctx: HookContext }): void | Promise<void>
  /** Скасування проведення (спека документа §5.5). */
  undoPosting?(args: { ctx: HookContext }): void | Promise<void>
}

/** Keys an object module may define. */
export const OBJECT_MODULE_KEYS = [
  "beforeWrite",
  "onWrite",
  "posting",
  "undoPosting",
] as const

/** Types an object module by its generated entity type; returns it as is. */
export function defineObjectModule<E extends object>(
  module: ObjectModule<E>
): ObjectModule<E> {
  return module
}
