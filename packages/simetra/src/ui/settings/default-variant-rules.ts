import type { RowView } from "simetra/data"
import type { UseRowsResult } from "simetra/data/react"
import { normalDateTime } from "simetra/model"
import { TAKEN, type SettingsDocumentActions } from "./actions"
import {
  STALE_CLIENT,
  documentItems,
  type DocumentFields,
  type DocumentItem,
  type SettingsDocument,
  type SettingsError,
} from "./documents"

/*
 * Правила типового варіанта без React (спека налаштувань інтерфейсу §5.7):
 * який документ чинний, як його встановити й зняти. Пише лише через дії порту
 * (`documentActions`), власного запису тут немає.
 */

export const DEFAULT_KIND = "defaultVariant"

type OpenedDefault = SettingsDocument<typeof DEFAULT_KIND>

/** What is known of the default variant of the target. */
export type DefaultVariantState =
  | { readonly state: "reading" }
  | { readonly state: "ready"; readonly variant: string }
  | {
      readonly state: "none"
      readonly reason?: "format-unknown" | "damaged"
    }
  | {
      readonly state: "failed"
      readonly error: SettingsError
      readonly retry: (() => void) | undefined
    }

/** How `set` and `clear` ended; `error` is for `RefusalText`. */
export type DefaultVariantAnswer =
  { readonly ok: true } | { readonly ok: false; readonly error: SettingsError }

/** Читання не дало відповіді, тож дія нічого не писала. */
export const NOT_READ = {
  code: "command.unavailable",
  fate: "not_applied",
} as const

/**
 * The documents of the default variant of the target, the one in force first:
 * the latest changed, of one moment the larger id.
 */
// Порядку вигляду правило не довіряє: за рівного часу сервер ставить першим
// менший id, а після власного запису рядок лишається на місці.
export function defaultDocuments(
  rows: readonly RowView[],
  fields: DocumentFields,
  target: string
): readonly DocumentItem[] {
  const moment = (row: RowView) => {
    const value = "values" in row ? row.values[fields.updatedAt] : undefined
    return typeof value === "string" ? (normalDateTime(value) ?? "") : ""
  }
  const later = (a: string, b: string) => (a > b ? -1 : a < b ? 1 : 0)
  return documentItems(
    [...rows].sort(
      (a, b) => later(moment(a), moment(b)) || later(a.key, b.key)
    ),
    fields,
    DEFAULT_KIND,
    target
  )
}

/** What the person has, by the list and the document in force, if any. */
export function shownDefault(
  view: Pick<UseRowsResult, "status" | "error" | "isStale" | "refresh">,
  current: OpenedDefault | undefined
): DefaultVariantState {
  if (view.isStale)
    return { state: "failed", error: STALE_CLIENT, retry: undefined }
  if (current === undefined) {
    if (view.status === "loading") return { state: "reading" }
    return view.status === "error"
      ? {
          state: "failed",
          error: view.error ?? NOT_READ,
          retry: view.refresh,
        }
      : { state: "none" }
  }
  switch (current.state) {
    case "ready":
      return { state: "ready", variant: current.body.variant }
    case "unreadable":
      return { state: "none", reason: current.reason }
    case "absent":
      return { state: "none" }
    default:
      return current
  }
}

/** The list as the server has it now; `atEnd` — these are all of them. */
export interface FreshDefaults {
  readonly items: readonly DocumentItem[]
  readonly atEnd: boolean
}

/** What a choice works through: the actions and the fresh reads of the port. */
export interface DefaultVariantPorts {
  readonly target: string
  readonly actions: SettingsDocumentActions
  readonly list: () => Promise<
    FreshDefaults | { readonly error: SettingsError }
  >
  readonly open: (id: string) => Promise<OpenedDefault>
}

/** Setting and clearing the default variant, one at a time. */
export function defaultVariantActions(ports: DefaultVariantPorts): {
  set(variant: string): Promise<DefaultVariantAnswer>
  clear(): Promise<DefaultVariantAnswer>
} {
  const { target, actions, list, open } = ports
  let tail: Promise<unknown> = Promise.resolve()

  // Рішення беруть зі свіжого переліку, тож друге чекає записів першого: разом
  // вони створили б два документи.
  function inTurn(run: () => Promise<DefaultVariantAnswer>) {
    const done = tail.then(run)
    tail = done.catch(() => {})
    return done
  }

  async function choose(variant: string): Promise<DefaultVariantAnswer> {
    const fresh = await list()
    if ("error" in fresh) return { ok: false, error: fresh.error }
    const body = { kind: DEFAULT_KIND, format: 1, variant } as const
    const current = fresh.items[0]
    if (current !== undefined) {
      // Перелік каже лише, який документ чинний; чи він ще є і яка в нього
      // база — свіже відкриття.
      const opened = await open(current.id)
      switch (opened.state) {
        case "ready":
          return answerOf(
            await actions.save({ id: current.id, base: opened.base, body })
          )
        case "absent":
          return TAKEN
        case "failed":
          return { ok: false, error: opened.error }
        case "reading":
          return { ok: false, error: NOT_READ }
        case "unreadable":
        // Поверх нечитаного не пишемо: новий документ новіший, тож діє він.
      }
    }
    const created = await actions.create({
      key: crypto.randomUUID(),
      target,
      // Назву людина не бачить, а реквізит обов'язковий.
      name: DEFAULT_KIND,
      body,
    })
    // Документ, знайдений за ключем після втраченої відповіді, показує лише
    // нове читання. Його збій записаного не скасовує.
    if (created.ok) await list().catch(() => {})
    return answerOf(created)
  }

  async function clearAll(): Promise<DefaultVariantAnswer> {
    for (;;) {
      const fresh = await list()
      if ("error" in fresh) return { ok: false, error: fresh.error }
      const [current, ...others] = fresh.items
      if (current === undefined) return { ok: true }
      // Чинний — останнім: інакше збій посередині мовчки повернув би старіший
      // вибір. Поки є ще документи, він чекає наступного переліку.
      const last = fresh.atEnd || others.length === 0
      for (const { id, base } of last ? [...others, current] : others) {
        const removed = await actions.remove({ id, base })
        if (!removed.ok) return answerOf(removed)
      }
      if (last) return { ok: true }
    }
  }

  return {
    set: (variant) =>
      inTurn(async () => {
        const first = await choose(variant)
        // Чинний тим часом змінили чи зняли. Повтор того самого запису писав
        // би в документ, якого вже немає, тож рішення — наново, від переліку.
        return !first.ok && first.error.code === "command.conflict"
          ? choose(variant)
          : first
      }),
    clear: () => inTurn(clearAll),
  }
}

const answerOf = (result: DefaultVariantAnswer): DefaultVariantAnswer =>
  result.ok ? { ok: true } : { ok: false, error: result.error }

/**
 * Awaits a new reading of a list a component shows: `useRows` only starts one.
 * The component hands over every frame with `show`, and `undefined` when it is
 * gone.
 */
export function listReader() {
  let latest: UseRowsResult | undefined
  const waiting: (() => void)[] = []

  /** The first settled frame, other than `before`. */
  async function settled(before?: UseRowsResult) {
    while (
      latest !== undefined &&
      (latest === before ||
        latest.status === "loading" ||
        latest.status === "refreshing")
    )
      await new Promise<void>((resolve) => waiting.push(resolve))
    return latest
  }

  return {
    show(result: UseRowsResult | undefined) {
      latest = result
      for (const resolve of waiting.splice(0)) resolve()
    },
    /** `undefined` — the component is gone, nothing was read. */
    async reread(): Promise<UseRowsResult | undefined> {
      // Читання, що вже летить, почалось раніше за дію: спершу воно.
      const before = await settled()
      // Цих двох станів `refresh()` не міняє: чекати було б нічого.
      if (before === undefined || before.isStale || before.status === "purged")
        return before
      before.refresh()
      return settled(before)
    },
  }
}
