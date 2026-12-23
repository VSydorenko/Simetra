import type { ObjectOperation, Operation } from "simetra/model"

/*
 * Версія в пакеті (`docs/architecture/posting.md` «Операції й пакет»,
 * ADR-0157): один носій на `run` і одна чиста згортка, яку читають і
 * `prepareInput` (рання відмова), і фази (відмова-страховка). Лише тут
 * читається власний `expectedVersion` операції; фази беруть версію через
 * `OpVersion`.
 */

/**
 * Вид звірки `update`: `fields` — за очікуваними значеннями, версії рядка не
 * судять (ADR-0096); `version` — за версією рядка.
 */
export type Reconciliation = "fields" | "version"

/** Опис операції для згортки; власну дію (К7) додає лише новий опис. */
export interface OperationFacts {
  action: ObjectOperation | "customAction"
  ownVersion: boolean
  expectedValues: boolean
  reconciliation: Reconciliation
  /** `false` — лише власна дія без ефектів (замок і право, значень не пише). */
  writes: boolean
}

export type ChainStep =
  | { verified: boolean }
  | { refusal: "no-chain" | "values-without-version" | "unverified" }

/**
 * Один крок згортки ключа: `prev` — ознака `verified` попередньої операції
 * над ключем (`undefined` — попередньої немає). Успадкувати версію можна лише
 * на перевіреному ланцюгу; винятку, крім власної дії без ефектів, немає.
 */
export function chainStep(
  prev: boolean | undefined,
  facts: OperationFacts
): ChainStep {
  if (facts.action === "create") return { verified: true }
  if (facts.expectedValues && !facts.ownVersion) {
    return { refusal: "values-without-version" }
  }
  if (facts.ownVersion) return { verified: facts.reconciliation === "version" }
  if (prev === undefined) return { refusal: "no-chain" }
  if (!prev && facts.writes) return { refusal: "unverified" }
  return { verified: prev }
}

/**
 * Операція в обсязі згортки: `delete`, `publish`, `unpublish` поза нею.
 * Видача й провізія версії не звіряють — їх судить стан рядка
 * (`*.not-pending`); провізія рівня скоупу рядок учасника змінює, тож нову
 * версію ключа, уже наявного в носії, записує сама фаза. Операції ключів
 * рядка «Користувачів» не змінюють: їх судить стан ключів принципала.
 */
export const inChain = (action: ObjectOperation): boolean =>
  action !== "delete" &&
  action !== "publish" &&
  action !== "unpublish" &&
  action !== "issueInvitation" &&
  action !== "provisionPrincipal" &&
  action !== "issuePrincipalKey" &&
  action !== "revokePrincipalKey"

interface VersionedOp {
  action: ObjectOperation
  object: { kind: string; name: string }
  id: string
  expectedVersion?: number
  expectedValues?: unknown
  reconciliation: Reconciliation
}

/** Ключ носія: об'єкт й `id` з тією ж нормалізацією регістру, що й `rowIdOf`. */
export const keyOf = (op: Pick<VersionedOp, "object" | "id">): string =>
  `${op.object.kind}.${op.object.name}:${op.id.toLowerCase()}`

export const factsOf = (op: VersionedOp): OperationFacts => ({
  action: op.action,
  ownVersion: op.expectedVersion !== undefined,
  expectedValues: op.expectedValues !== undefined,
  reconciliation: op.reconciliation,
  writes: true,
})

/** Власна версія операції, що поза згорткою (дріт вимагає її сам). */
export const ownVersion = (op: Operation): number | undefined =>
  "expectedVersion" in op ? op.expectedVersion : undefined

interface ChainEntry {
  version: number
  verified: boolean
}

/** Мапа запуску «ключ → {версія, verified}»; на спробу, `ctx.run` має свою. */
export type Chain = Map<string, ChainEntry>

/**
 * Версії фаз однієї операції. Власний `expectedVersion` має пріоритет лише
 * для першої фази (замок чи ядро): її результат ставить мапу, і далі кожна
 * фаза операції бере версію з неї.
 */
export class OpVersion {
  private moved = false

  private constructor(
    private readonly chain: Chain,
    private readonly key: string,
    private readonly own: number | undefined,
    private readonly verified: boolean
  ) {}

  /** `undefined` у разі відмови згортки — вона ж до бази не доходить. */
  static begin(chain: Chain, op: VersionedOp): OpVersion | undefined {
    const key = keyOf(op)
    const step = chainStep(chain.get(key)?.verified, factsOf(op))
    return "refusal" in step
      ? undefined
      : new OpVersion(chain, key, op.expectedVersion, step.verified)
  }

  /** Версія наступної фази; `undefined` — версії немає. */
  next(): number | undefined {
    return !this.moved && this.own !== undefined
      ? this.own
      : this.chain.get(this.key)?.version
  }

  /** Результат фази — нова версія ключа. */
  record(version: number): void {
    this.chain.set(this.key, { version, verified: this.verified })
    this.moved = true
  }
}
