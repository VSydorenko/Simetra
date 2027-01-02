import {
  CommandFailure,
  HIDDEN_VALUE,
  READ_LIMIT_MAX,
  keysetFilter,
  nullableOf,
  nullsFirstOf,
  type ObjectFilter,
  type OrderBy,
  type ReadCells,
} from "simetra/model"
import { answeredPlace, pairCells, type RowCells } from "./cells"
import type { Form } from "./forms"
import {
  includedFrom,
  mergeIncluded,
  type IncludeStep,
  type Included,
} from "./include"
import { readRows, rowsOf, type BoundSource, type RowsQuery } from "./source"
import type {
  GenerationToken,
  Key,
  KnownSnapshot,
  ServerRow,
  Values,
  ViewSpec,
} from "./types"

/*
 * Вікно (`docs/architecture/client-data.md` «Публічний API читання», «Вікно `useRows`»): сторінки keyset-читання в
 * серверному порядку. Модуль не знає сховища — лише склад вікна й побудову
 * та читання однієї сторінки; запис рядків і власність — `readers.ts`.
 * Вікно не тримає значень рядків (`client-data.md` «Публічний API читання», «Вікно `useRows`»): сторінка — ключі й курсор, значення
 * показує рядок `ObjectStore`.
 */

/**
 * The sort columns of a row and its key: the keyset boundary of a page. `hidden`
 * names the fields through references without access; their values are `null`.
 * A row whose order cells are not read never becomes a cursor.
 */
export interface WindowCursor extends ReadCells {
  readonly key: Key
}

/**
 * The lower bound a page was read with: `start` — from the first row of the
 * order; `after` — strictly after the last row of the previous page at the
 * moment of the read; `from` — from the page's own first row inclusive, while
 * the previous page is unknown (a page read by `loadBefore`); `unread` — the
 * bound went with a lost right: until `restorePlaces` (`cells-loss.ts`) names a
 * new one, the page is read on from the one before it.
 */
export type WindowLower = KnownLower | { readonly kind: "unread" }
/** A bound a page can be read from. */
export type KnownLower =
  | { readonly kind: "start" }
  | { readonly kind: "after"; readonly cursor: WindowCursor }
  | { readonly kind: "from"; readonly cursor: WindowCursor }

/** One page of the window. */
export interface WindowPage {
  readonly keys: readonly Key[]
  readonly lower: WindowLower
  /** The generation of the read that wrote the page. */
  readonly generation: number
}

/** The composition of a window: its pages in list order. */
export interface WindowState {
  readonly pages: readonly WindowPage[]
  /** Changes only with a new composition (`client-data.md` «Публічний API читання», «Вікно `useRows`»). */
  readonly chain: number
  readonly target: "start" | "end" | "keep"
  /** The first page starts the order: nothing lies before it. */
  readonly atStart: boolean
  /** The last page generation given out. */
  readonly generation: number
  /**
   * The server position a direction has read up to, set only when a read
   * brought nothing the window did not already hold: the next read of that
   * direction continues from it instead of repeating the same request.
   */
  readonly frontier: {
    readonly after?: WindowCursor
    readonly before?: WindowCursor
  }
}

/** The window before its first page. */
export const EMPTY_WINDOW: WindowState = {
  pages: [],
  chain: 0,
  target: "start",
  atStart: true,
  generation: 0,
  frontier: {},
}

/** The window without `dropped` keys (a purge); a page left empty goes. */
export function dropKeys(
  window: WindowState,
  dropped: ReadonlySet<Key>
): WindowState {
  const pages = window.pages
    .map((page) => ({
      ...page,
      keys: page.keys.filter((key) => !dropped.has(key)),
    }))
    .filter((page) => page.keys.length > 0)
  return { ...window, pages }
}

/**
 * The window without the values of its cursors: a right to them is lost. The
 * keys stay. Every page gets a new generation, so a re-read in flight, whose
 * answer still has the values, writes nothing.
 */
export function withoutCursors(window: WindowState): WindowState {
  let { generation } = window
  const pages = window.pages.map((page) => ({
    ...page,
    lower:
      page.lower.kind === "start" ? page.lower : { kind: "unread" as const },
    generation: ++generation,
  }))
  return { ...window, pages, generation, frontier: {} }
}

/** The keys of the pages, in list order. */
export const keysOfPages = (pages: readonly WindowPage[]): Key[] =>
  pages.flatMap((page) => page.keys)

/** The sort columns and the key of a place (`placeOf`) as a keyset cursor. */
export function cursorOf(
  orderBy: OrderBy,
  keyName: string,
  place: Values
): WindowCursor {
  const picked: Record<string, unknown> = {}
  const hidden: string[] = []
  for (const { attribute } of orderBy) {
    if (attribute === keyName) continue
    const value = place[attribute]
    if (value === HIDDEN_VALUE) hidden.push(attribute)
    picked[attribute] = value === HIDDEN_VALUE ? null : value
  }
  return {
    values: picked,
    key: place[keyName] as Key,
    ...(hidden.length === 0 ? {} : { hidden }),
  }
}

/**
 * Whether the cursor holds a sort value this version of the application does
 * not know. The server gives every sort column, `null` when empty, so a value
 * that is missing is unknown too: a JSON snapshot drops an own `undefined`.
 */
export const unknownCursor = (
  orderBy: OrderBy,
  keyName: string,
  { values }: WindowCursor
): boolean =>
  orderBy.some(
    ({ attribute }) => attribute !== keyName && values[attribute] === undefined
  )

/**
 * The keyset condition of a page of `form` next to `cursor`: the one place
 * that builds it. A sort value this version of the application does not know
 * cannot be named to the server, and taken for NULL it would silently end the
 * list there; so the read is refused with `command.stale-client`, without a
 * request and without the sticky mark of the object: the shown rows stay, and
 * the object is still written.
 */
export function pageCondition(
  { object, spec, foreign, orderInfo }: Form,
  cursor: WindowCursor,
  direction: "after" | "before"
): ObjectFilter {
  const orderBy =
    (spec as Extract<ViewSpec, { kind: "full" | "window" }>).orderBy ?? []
  if (unknownCursor(orderBy, object.entry.keyName, cursor))
    throw new CommandFailure({
      code: "command.stale-client",
      object: object.ref,
    })
  return keysetFilter(
    orderBy,
    { ...cursor, direction },
    object.entry.keyName,
    nullableOf(orderInfo),
    (name) => foreign.has(name)
  )
}

/**
 * The order of a read that walks the list backwards: every direction and the
 * place of NULL mirrored, the key last (descending). The server appends the
 * key ascending itself, so the mirror has to name it.
 */
export function reversedOrder(orderBy: OrderBy, keyName: string): OrderBy {
  const mirrored = orderBy.map((entry) => {
    if (entry.attribute === keyName) {
      return {
        attribute: entry.attribute,
        direction:
          entry.direction === "asc" ? ("desc" as const) : ("asc" as const),
      }
    }
    const first = nullsFirstOf(entry)
    return {
      attribute: entry.attribute,
      direction:
        entry.direction === "asc" ? ("desc" as const) : ("asc" as const),
      nulls: first ? ("last" as const) : ("first" as const),
    }
  })
  return orderBy.at(-1)?.attribute === keyName
    ? mirrored
    : [...mirrored, { attribute: keyName, direction: "desc" as const }]
}

/** What `fetchPage` returns: the rows in list order and whether the order ended. */
export interface FetchedPage {
  readonly rows: ServerRow[]
  /** The cells of the rows, when the order has fields through references. */
  readonly cells: RowCells
  /** The targets the read answered for, when it asked for `include`. */
  readonly included: Included
  /** The read went past the last row of its direction: no further page. */
  readonly end: boolean
}

/**
 * The query of one keyset read of `form`: `cursor` is the boundary of the
 * previous read (strictly after it in `direction`); without it — the start
 * of that direction.
 */
function pageQuery(
  form: Form,
  direction: "after" | "before",
  cursor: WindowCursor | undefined,
  limit: number
): RowsQuery {
  const o = form.object
  const spec = form.spec as Extract<ViewSpec, { kind: "full" | "window" }>
  const orderBy = spec.orderBy ?? []
  const keyName = o.entry.keyName
  const query: OrderBy =
    direction === "after" ? orderBy : reversedOrder(orderBy, keyName)
  const keyset =
    cursor === undefined ? undefined : pageCondition(form, cursor, direction)
  const where: ObjectFilter | undefined =
    spec.where === undefined
      ? keyset
      : keyset === undefined
        ? spec.where
        : { and: [spec.where, keyset] }
  return {
    object: o.ref,
    ...(query.length === 0 ? {} : { orderBy: query }),
    ...(where === undefined ? {} : { where }),
    limit,
  }
}

/**
 * Reads one page of `form` (a `window`, or a `full` that went over its
 * limit) next to `cursor`; without it — from the start of the order
 * (`after`) or from its end (`before`). A page cut by the response budget
 * (`more`) is continued by a keyset from its last row; a read that does not
 * move the cursor is not repeated. `undefined` once `token` is invalid.
 */
export async function fetchPage(
  source: BoundSource,
  form: Form,
  request: { direction: "after" | "before"; cursor?: WindowCursor | undefined },
  token: GenerationToken,
  pageSize: number,
  include: readonly IncludeStep[] = []
): Promise<FetchedPage | undefined> {
  const o = form.object
  const spec = form.spec as Extract<ViewSpec, { kind: "full" | "window" }>
  const orderBy = spec.orderBy ?? []
  const keyName = o.entry.keyName
  const { direction } = request
  const rows: ServerRow[] = []
  const cells = new Map<ServerRow, ReadCells>()
  let cursor = request.cursor
  let end = false
  let included: Included = includedFrom(include, [], undefined, null)
  for (;;) {
    const page = await readRows(source, o.entry, {
      ...pageQuery(form, direction, cursor, pageSize - rows.length),
      ...(include.length === 0
        ? {}
        : { include: include.map((step) => step.attribute) }),
    })
    // Звільнений чи перезапитаний вигляд далі не читає (токен покоління).
    if (!token.valid) return undefined
    included = mergeIncluded(
      included,
      includedFrom(
        include,
        page.rows.map((row) => row.values),
        page.included,
        page.epoch
      )
    )
    rows.push(...page.rows)
    pairCells(cells, page.rows, page.cells)
    const tail = page.rows.at(-1)
    // Порожня відповідь не просуває курсора: повторювати нічого. Без `more`
    // вона означає кінець порядку.
    if (tail === undefined) {
      end = !page.more
      break
    }
    if (rows.length >= pageSize) break
    if (!page.more) {
      end = true
      break
    }
    cursor = cursorOf(orderBy, keyName, answeredPlace(form, tail, cells))
  }
  return {
    rows: direction === "after" ? rows : rows.reverse(),
    cells,
    included,
    end,
  }
}

/** A page to re-read: `at` — its place in the window. */
export interface PageToRead {
  /** `undefined` — a lost right took it: the page goes on from the one before. */
  readonly lower: KnownLower | undefined
  readonly keys: readonly Key[]
  readonly at: number
}

/** What one chain of reads covers: a page, or neighbouring ones together. */
interface Span {
  readonly lower: KnownLower
  readonly keys: readonly Key[]
  /** The rows to read: as many as the pages would read one by one. */
  readonly size: number
}

/**
 * The spans of a list ordered through references: every read sorts the whole
 * list, whatever its `limit`, so neighbouring pages go by one statement up to
 * `READ_LIMIT_MAX` rows. A page without a bound has nowhere else to start, so it
 * joins the one before it whatever their size; the read goes on by rounds.
 */
function spansOf(pages: readonly PageToRead[], pageSize: number): Span[] {
  const spans: Span[] = []
  pages.forEach(({ lower, keys, at }, i) => {
    const size = Math.max(pageSize, keys.length)
    const last = spans.at(-1)
    if (
      last !== undefined &&
      pages[i - 1]!.at === at - 1 &&
      (lower === undefined || last.size + size <= READ_LIMIT_MAX)
    )
      spans[spans.length - 1] = {
        ...last,
        keys: [...last.keys, ...keys],
        size: last.size + size,
      }
    else if (lower !== undefined) spans.push({ lower, keys, size })
  })
  return spans
}

/**
 * The pages a re-read walks by the order. A page whose bound a lost right took is
 * one of them only after another: with nothing before it its rows are read by key.
 */
export const pagesToRead = (
  pages: readonly Pick<WindowPage, "keys" | "lower">[]
): PageToRead[] => {
  const first = pages.findIndex(({ lower }) => lower.kind !== "unread")
  return pages.flatMap(({ keys, lower }, at) =>
    first < 0 || at < first
      ? []
      : [{ keys, lower: lower.kind === "unread" ? undefined : lower, at }]
  )
}

/**
 * How many heavy statements one re-read of the list costs the database, by its
 * pages now: those of {@link spansOf} in an order through references, one in
 * any other.
 */
export const rereadCost = (form: Form, window: WindowState | undefined) =>
  form.foreign.size === 0 || window === undefined
    ? 1
    : Math.max(
        1,
        spansOf(pagesToRead(window.pages), form.pageSize).reduce(
          (sum, { size }) => sum + Math.ceil(size / READ_LIMIT_MAX),
          0
        )
      )

/**
 * The system re-read of a window's pages (`client-data.md` «Швидкодія», «Системне перечитування вікна й `full`»): every page again from its
 * lower bound, all of them in one call of the source per round, `pageSize`
 * rows each. `known` gives the `known` of a page from its own keys (`client-data.md` «Швидкодія», «`known`»): a
 * row the core still holds comes back as a marker, resolved to the held row
 * (`ServerRow.marker`). A page that holds more keys than `pageSize` (an own
 * `create` put first, `client-write.md` «`create`») reads as many rows as it holds, so the rows it
 * pushed past the page stay read in place. One query asks for at most
 * `READ_LIMIT_MAX` rows: a page cut by that limit or by the response budget
 * (`more`) goes on from its last row in the next round, with the `known` of
 * its keys not yet read. The rows come per page, in the order
 * of `pages`, with their cells; a `from` page starts strictly after its cursor, the cursor row
 * is the caller's to confirm.
 *
 * In an order through references the rows come per span ({@link spansOf}), and
 * the spans are read one after another, each to its end: the database does one
 * heavy read of the list at a time.
 *
 * `undefined` once `token` is invalid: judged after every request, no further
 * one is sent.
 */
export async function rereadPages(
  source: BoundSource,
  form: Form,
  pages: readonly PageToRead[],
  known: (keys: readonly Key[]) => KnownSnapshot | undefined,
  token: GenerationToken,
  pageSize: number
): Promise<{ rows: ServerRow[][]; cells: RowCells } | undefined> {
  const o = form.object
  const spec = form.spec as Extract<ViewSpec, { kind: "full" | "window" }>
  const orderBy = spec.orderBy ?? []
  const keyName = o.entry.keyName
  const isInTurn = form.foreign.size > 0
  const spans: readonly Span[] = isInTurn
    ? spansOf(pages, pageSize)
    : pages.flatMap(({ lower, keys }) =>
        // Меж без значення власний порядок не має.
        lower === undefined
          ? []
          : [{ lower, keys, size: Math.max(pageSize, keys.length) }]
      )
  const rows: ServerRow[][] = spans.map(() => [])
  const cells = new Map<ServerRow, ReadCells>()
  const cursors: (WindowCursor | undefined)[] = spans.map(({ lower }) =>
    lower.kind === "start" ? undefined : lower.cursor
  )
  const waiting = spans.map((_, i) => i)
  const nextSpans = () => waiting.splice(0, isInTurn ? 1 : waiting.length)
  let open = nextSpans()
  while (open.length > 0) {
    // Продовження сторінки несе `known` лише ще не прочитаних її ключів.
    const snapshots = open.map((i) => {
      const read = new Set(rows[i]!.map((row) => row.key))
      return known(spans[i]!.keys.filter((key) => !read.has(key)))
    })
    // Сторінка з власним `create` попереду може бути більшою за межу
    // одного запиту: її дочитує наступний раунд від останнього рядка.
    const limits = open.map((i) =>
      Math.min(READ_LIMIT_MAX, spans[i]!.size - rows[i]!.length)
    )
    const { items } = await source.read(
      open.map((i, at) => {
        const snapshot = snapshots[at]
        return {
          type: "query",
          query: pageQuery(form, "after", cursors[i], limits[at]!),
          ...(snapshot === undefined ? {} : { known: snapshot.known }),
        }
      })
    )
    if (!token.valid) return undefined
    const next: number[] = []
    for (const [at, item] of items.entries()) {
      const i = open[at]!
      if (!item.ok) throw new CommandFailure(item.error)
      if (!("rows" in item))
        throw new CommandFailure({ code: "command.internal" })
      const got = rowsOf(o.entry, item.rows.rows, item.epoch, snapshots[at])
      rows[i]!.push(...got)
      pairCells(cells, got, item.rows.cells)
      const tail = got.at(-1)
      // Порожня відповідь чи неповна без `more` — сторінка прочитана;
      // обрізану бюджетом чи межею запиту продовжує keyset від її
      // останнього рядка.
      if (
        tail !== undefined &&
        (item.rows.more === true || got.length >= limits[at]!) &&
        rows[i]!.length < spans[i]!.size
      ) {
        cursors[i] = cursorOf(
          orderBy,
          keyName,
          answeredPlace(form, tail, cells)
        )
        next.push(i)
      }
    }
    open = next.length > 0 ? next : nextSpans()
  }
  return { rows, cells }
}
