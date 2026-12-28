import type { ObjectOperation } from "simetra/model"

/*
 * Версія в пакеті (`docs/architecture/posting.md` «Операції й пакет»,
 * ADR-0157): один носій на `run` і одна чиста згортка, яку читають і
 * `prepareInput` (рання відмова), і фази (відмова-страховка). Лише тут
 * читається власний `expectedVersion` операції; фази беруть версію через
 * `OpVersion`, а `delete`, `publish`, `unpublish` — через `Chain.own`.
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
 * (`*.not-pending`); провізія рівня скоупу рядок учасника змінює, тож
 * передає цю зміну носію (`Chain.platformChanged`). Операції ключів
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

interface ChainEntry {
  version: number
  verified: boolean
}

/** Зміна рядка самою платформою: версія під її замком і версія після неї. */
interface PlatformChange {
  before: number
  after: number
}

/** Носій версій запуску; на спробу, `ctx.run` має свій. */
export class Chain {
  private readonly entries = new Map<string, ChainEntry>()
  /**
   * Зміни платформи — окремо від `entries`: ключ, якого пакет ще не торкався,
   * не дає операції без версії нічого успадкувати (`no-chain`).
   */
  private readonly changes = new Map<string, PlatformChange>()

  /**
   * Документи, які цей запуск відкрив повторно й ще має провести. Борг — тут, а
   * не в рядку: після відкриття `posted` уже `false`, як у чернетки.
   */
  private readonly owed = new Set<string>()

  /** `update` відкрив проведений документ: проведення за запуском. */
  owePosting(key: string): void {
    this.owed.add(key)
  }

  /** Чи винен запуск проведення документа; борг цим погашено. */
  takeOwedPosting(key: string): boolean {
    return this.owed.delete(key)
  }

  /** Чи винен запуск проведення документа; борг лишається. */
  owesPosting(key: string): boolean {
    return this.owed.has(key)
  }

  /**
   * Документи, які `create` чи `update` цього запуску вже перевірив для
   * проведення: `post` далі в пакеті не питає вдруге. Чужа зміна між ними й
   * так дає `conflict`.
   */
  private readonly checked = new Set<string>()

  /** Документ перевірено для проведення. */
  recordChecked(key: string): void {
    this.checked.add(key)
  }

  /** Чи перевірено документ; діє на одне проведення. */
  takeChecked(key: string): boolean {
    return this.checked.delete(key)
  }

  /** Остання версія ключа в цьому запуску. */
  get(key: string): Readonly<ChainEntry> | undefined {
    return this.entries.get(key)
  }

  /** Результат фази операції — нова версія ключа. */
  record(key: string, entry: ChainEntry): void {
    this.entries.set(key, entry)
  }

  /**
   * Рядок змінила платформа, а не операція пакета. `before` — версія під
   * замком цієї зміни, з бази, а не з носія: лише порівняння з нею відрізняє
   * зміну платформи від чужої (хука), яку мовчки перезаписати не можна.
   */
  platformChanged(
    op: Pick<VersionedOp, "object" | "id">,
    before: number,
    after: number
  ): void {
    const key = keyOf(op)
    const held = this.entries.get(key)
    if (held?.version === before) {
      this.entries.set(key, { ...held, version: after })
    }
    // Дві зміни поспіль — одна: клієнт знає лише версію до першої.
    const last = this.changes.get(key)
    this.changes.set(key, {
      before: last?.after === before ? last.before : before,
      after,
    })
  }

  /**
   * Власна версія операції: ту, що була до зміни платформи, замінює версія
   * після неї; будь-яку іншу судить ядро.
   */
  own(op: Pick<VersionedOp, "object" | "id" | "expectedVersion">) {
    const change = this.changes.get(keyOf(op))
    return change !== undefined && op.expectedVersion === change.before
      ? change.after
      : op.expectedVersion
  }
}

/**
 * Версії фаз однієї операції. Власний `expectedVersion` має пріоритет лише
 * для першої фази (замок чи ядро): її результат ставить носій, і далі кожна
 * фаза операції бере версію з нього.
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
      : new OpVersion(chain, key, chain.own(op), step.verified)
  }

  /** Версія наступної фази; `undefined` — версії немає. */
  next(): number | undefined {
    return !this.moved && this.own !== undefined
      ? this.own
      : this.chain.get(this.key)?.version
  }

  /** Результат фази — нова версія ключа. */
  record(version: number): void {
    this.chain.record(this.key, { version, verified: this.verified })
    this.moved = true
  }

  /** Операція відкрила проведений документ: провести його має цей запуск. */
  owePosting(): void {
    this.chain.owePosting(this.key)
  }

  /** Чи винен запуск проведення; `true` дістає одна операція. */
  takeOwedPosting(): boolean {
    return this.chain.takeOwedPosting(this.key)
  }
}
