import type { RowView } from "simetra/data"
import type { UseRowsResult } from "simetra/data/react"
import {
  normalDateTime,
  type DocumentBody,
  type DocumentKind,
} from "simetra/model"
import { TAKEN, type SettingsDocumentActions } from "./actions"
import {
  NOT_READ,
  STALE_CLIENT,
  documentItems,
  type DocumentFields,
  type DocumentItem,
  type SettingsBodyBase,
  type SettingsDocument,
  type SettingsError,
} from "./documents"

/*
 * Правила єдиного вибору людини для цілі — типовий варіант, колонки списку — без
 * React (спека налаштувань інтерфейсу §5.7): який документ виду чинний, як його
 * встановити й зняти. Пише лише через дії порту (`documentActions`), власного
 * запису тут немає.
 */

/** What is known of the choice of the person for the target. */
export type ChosenState<K extends DocumentKind = DocumentKind> =
  | { readonly state: "reading" }
  | {
      readonly state: "ready"
      readonly body: DocumentBody<K>
      /** The document in force, for {@link SeenChoice}. */
      readonly id: string
      readonly base: SettingsBodyBase
    }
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
export type ChosenAnswer =
  { readonly ok: true } | { readonly ok: false; readonly error: SettingsError }

/**
 * The documents of the choice of the target, the one in force first: the
 * latest changed, of one moment the larger id.
 */
// Порядку вигляду правило не довіряє: за рівного часу сервер ставить першим
// менший id, а після власного запису рядок лишається на місці.
export function chosenDocuments(
  rows: readonly RowView[],
  fields: DocumentFields,
  kind: DocumentKind,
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
    kind,
    target
  )
}

/** What the person has, by the list and the document in force, if any. */
export function shownChoice<K extends DocumentKind>(
  view: Pick<UseRowsResult, "status" | "error" | "isStale" | "refresh">,
  current: { id: string; opened: SettingsDocument<K> } | undefined
): ChosenState<K> {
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
  const { id, opened } = current
  switch (opened.state) {
    case "ready":
      return { state: "ready", body: opened.body, id, base: opened.base }
    case "unreadable":
      return { state: "none", reason: opened.reason }
    case "absent":
      return { state: "none" }
    default:
      return opened
  }
}

/** The list as the server has it now; `atEnd` — these are all of them. */
export interface FreshChoices {
  readonly items: readonly DocumentItem[]
  readonly atEnd: boolean
}

/**
 * What the person saw when choosing: the document in force, or `null` — there
 * was none. With it the first write goes at once, without reading the list
 * again, so a choice made right before leaving the screen is not lost.
 */
export type SeenChoice = {
  readonly id: string
  readonly base: SettingsBodyBase
} | null

/** What a choice works through: the actions and the fresh reads of the port. */
export interface ChosenPorts<K extends DocumentKind> {
  readonly kind: K
  readonly target: string
  readonly actions: SettingsDocumentActions
  readonly list: () => Promise<FreshChoices | { readonly error: SettingsError }>
  readonly open: (id: string) => Promise<SettingsDocument<K>>
}

export interface ChosenActions<K extends DocumentKind> {
  set(body: DocumentBody<K>, seen?: SeenChoice): Promise<ChosenAnswer>
  clear(seen?: SeenChoice): Promise<ChosenAnswer>
}

/** Setting and clearing the choice, one at a time. */
export function chosenActions<K extends DocumentKind>(
  ports: ChosenPorts<K>
): ChosenActions<K> {
  const { kind, target, actions, list, open } = ports
  let tail: Promise<unknown> = Promise.resolve()
  // Документ, який створив сам вибір: екран міг ще не прочитати його, і друга
  // дія від «нічого немає» створила б другий.
  let own: Exclude<SeenChoice, null> | undefined
  // Ключ створення, про яке невідомо, чи воно записалось: повтор з іншим дав би
  // другий документ.
  let unsettled: string | undefined

  // Рішення беруть зі свіжого переліку, тож друге чекає записів першого: разом
  // вони створили б два документи.
  function inTurn(run: () => Promise<ChosenAnswer>) {
    const done = tail.then(run)
    tail = done.catch(() => {})
    return done
  }

  async function create(body: DocumentBody<K>) {
    const key = unsettled ?? crypto.randomUUID()
    const created = await actions.create({
      key,
      target,
      // Назву людина не бачить, а реквізит обов'язковий.
      name: kind,
      body,
    })
    unsettled =
      !created.ok && "fate" in created.error && created.error.fate === "unknown"
        ? key
        : undefined
    if (created.ok && created.base !== undefined)
      own = { id: key, base: created.base }
    return created
  }

  async function choose(body: DocumentBody<K>): Promise<ChosenAnswer> {
    const fresh = await list()
    if ("error" in fresh) return { ok: false, error: fresh.error }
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
          // Новий документ був би новіший за чинний і сховав би вибір, який
          // записала новіша збірка. Пошкоджений нічого не каже: його заміняє
          // новий, а поверх нього самого не пишемо.
          if (opened.reason === "format-unknown") return NEWER_FORMAT
      }
    }
    const created = await create(body)
    // Документ, знайдений за ключем після втраченої відповіді, показує лише
    // нове читання. Його збій записаного не скасовує.
    if (created.ok) await list().catch(() => {})
    return answerOf(created)
  }

  /** The first write, over what the person saw. */
  async function chooseSeen(
    body: DocumentBody<K>,
    seen: SeenChoice
  ): Promise<ChosenAnswer> {
    const at = seen ?? own
    return answerOf(
      await (at === undefined
        ? create(body)
        : actions.save({ id: at.id, base: at.base, body }))
    )
  }

  /** Why these documents may not be taken out; `undefined` — they may. */
  // Тіл перелік не має, тож кожен відкриваємо — раніше, ніж знімемо хоч один із
  // переліку. Побачений документ `clear` на цю мить уже міг зняти: відмова його
  // не вертає. Без відповіді теж не знімаємо: це міг бути новіший.
  async function keptFromClearing(
    items: readonly DocumentItem[]
  ): Promise<ChosenAnswer | undefined> {
    for (const { id } of items) {
      const opened = await open(id)
      if (opened.state === "failed") return { ok: false, error: opened.error }
      if (opened.state === "reading") return { ok: false, error: NOT_READ }
      if (opened.state === "unreadable" && opened.reason === "format-unknown")
        return NEWER_FORMAT
    }
    return undefined
  }

  async function clearAll(): Promise<ChosenAnswer> {
    for (;;) {
      const fresh = await list()
      if ("error" in fresh) return { ok: false, error: fresh.error }
      const [current, ...others] = fresh.items
      if (current === undefined) return { ok: true }
      const refused = await keptFromClearing(fresh.items)
      if (refused !== undefined) return refused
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
    set: (body, seen) =>
      inTurn(async () => {
        const first = await (seen === undefined
          ? choose(body)
          : chooseSeen(body, seen))
        // Чинний тим часом змінили чи зняли. Повтор того самого запису писав
        // би в документ, якого вже немає, тож рішення — наново, від переліку.
        return !first.ok && first.error.code === "command.conflict"
          ? choose(body)
          : first
      }),
    clear: (seen) =>
      inTurn(async () => {
        const at = seen === undefined ? undefined : (seen ?? own)
        own = undefined
        unsettled = undefined
        // Побачений — одразу, без переліку: сторінку могли вже залишити, а
        // перелік читає її компонент. Решту, якщо вона є, прибирає він.
        if (at !== undefined) {
          const removed = await actions.remove({ id: at.id, base: at.base })
          if (!removed.ok && removed.error.code !== "command.conflict")
            return answerOf(removed)
        }
        return clearAll()
      }),
  }
}

/** Вибір записала новіша збірка: допомагає лише оновлена сторінка. */
const NEWER_FORMAT: ChosenAnswer = { ok: false, error: STALE_CLIENT }

const answerOf = (result: ChosenAnswer): ChosenAnswer =>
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
