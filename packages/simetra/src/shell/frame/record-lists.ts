import type { DeviceSettings } from "simetra/ui"

/*
 * Правила переліків записів людини, без React і сховища: «Відкриті» й нещодавні
 * (спека моделі інтерфейсу §5.6 «Відкриті сторінки»).
 */

export type OpenPage = DeviceSettings["openPages"][number]
/** Вибране у відкритому звіті, як його тримає запис. */
export type OpenChoice = Pick<OpenPage, "settings" | "off" | "look" | "own">
export type RecordRef = DeviceSettings["recentRecords"][number]

/** Незакріплених сторінок не більше; те саме вміщує й сховище. */
export const OPEN_MAX = 20
const RECENT_MAX = 20

export const isSame = (a: RecordRef, b: RecordRef) =>
  a.object === b.object && a.key === b.key

const lastTurn = (pages: readonly OpenPage[]) =>
  pages.reduce((most, { used }) => Math.max(most, used), 0)

/**
 * Сторінку відкрито чи знову показано. Місце наявної не міняється; зайвою стає
 * та, до якої найдовше не повертались, але не сама відкрита; розшифровки
 * забирає межа першими: їх відкривають десятками, а картку людина правила.
 */
export function opened(
  pages: readonly OpenPage[],
  { object, key }: RecordRef,
  choice?: OpenChoice,
  isDerived = false
): readonly OpenPage[] {
  const at = pages.findIndex((one) => isSame(one, { object, key }))
  const { settings, off, look, own } = choice ?? pages[at] ?? {}
  const page = {
    ...{ object, key, used: lastTurn(pages) + 1 },
    ...(settings === undefined ? {} : { settings }),
    ...(off === undefined || off.length === 0 ? {} : { off }),
    ...(look === undefined ? {} : { look }),
    ...(own === undefined ? {} : { own }),
    ...(isDerived || pages[at]?.derived ? { derived: true } : {}),
  }
  if (at >= 0) {
    // Уже остання за використанням: сховище не чіпаємо.
    if (pages[at]!.used === page.used - 1) return pages
    return pages.map((one, n) => (n === at ? page : one))
  }
  const next = [...pages, page]
  while (next.length > OPEN_MAX) {
    const rest = next.filter((one) => one !== page)
    const derived = rest.filter((one) => one.derived)
    const others = derived.length > 0 ? derived : rest
    const oldest = others.reduce((a, b) => (b.used < a.used ? b : a))
    next.splice(next.indexOf(oldest), 1)
  }
  return next
}

/** Вибране у відкритому звіті; закритого воно не вертає. */
export function withChoice(
  pages: readonly OpenPage[],
  page: RecordRef,
  { settings, off = [], look, own }: OpenChoice
): readonly OpenPage[] {
  const now = pages.find((one) => isSame(one, page))
  if (now === undefined) return pages
  const text = (choice: OpenChoice) =>
    JSON.stringify([
      ...[choice.settings, choice.off ?? []],
      ...[choice.look, choice.own],
    ])
  if (text(now) === text({ settings, off, look, own })) return pages
  const { object, key, used, derived } = now
  const next = {
    ...{ object, key, used },
    ...(settings === undefined ? {} : { settings }),
    ...(off.length === 0 ? {} : { off }),
    ...(look === undefined ? {} : { look }),
    ...(own === undefined ? {} : { own }),
    ...(derived === undefined ? {} : { derived }),
  }
  return pages.map((one) => (one === now ? next : one))
}

/** Відкрита сторінка об'єкта, до якої вертались останньою; не розшифровка. */
export const lastOf = (
  pages: readonly OpenPage[],
  object: string
): OpenPage | undefined =>
  pages
    .filter((one) => one.object === object && one.derived !== true)
    .reduce<OpenPage | undefined>(
      (last, one) => (last === undefined || one.used > last.used ? one : last),
      undefined
    )

/** Перелік без запису; той самий об'єкт, коли його там не було. */
export function without<T extends RecordRef>(
  records: readonly T[],
  record: RecordRef
): readonly T[] {
  return records.some((one) => isSame(one, record))
    ? records.filter((one) => !isSame(one, record))
    : records
}

/** Куди йти після закриття: праворуч, інакше ліворуч, інакше нікуди. */
export function neighbour<T extends RecordRef>(
  records: readonly T[],
  record: RecordRef
): T | undefined {
  const at = records.findIndex((one) => isSame(one, record))
  return at < 0 ? undefined : (records[at + 1] ?? records[at - 1])
}

/** Показаний перелік: активна сторінка своєї вкладки є в ньому завжди. */
export function shownPages(
  pages: readonly RecordRef[],
  active: RecordRef | undefined
): readonly RecordRef[] {
  return active === undefined || pages.some((one) => isSame(one, active))
    ? pages
    : [...pages, active]
}

/** Запис відкрито: він перший серед нещодавніх. */
export function visited(
  records: readonly RecordRef[],
  { object, key }: RecordRef
): readonly RecordRef[] {
  const record = { object, key }
  if (records[0] !== undefined && isSame(records[0], record)) return records
  return [record, ...without(records, record)].slice(0, RECENT_MAX)
}
