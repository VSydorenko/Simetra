import {
  REPORT_TITLE_MAX,
  type ConditionKind,
  type LocalizedString,
  type ScreenChoice,
  type TableChoice,
} from "simetra/model"
import type { FieldColumn } from "../fields/columns"
import { idsOf, withUnknown } from "./list-columns"

/*
 * Поля відбору над списком: які показано, з яким видом умови й назвою, і як їх
 * міняє людина. Чисті функції без React; значень умов тут немає, вони в адресі.
 */

/** What a person chose for a list: its table and the fields over it. */
export type ListTableChoice = TableChoice & {
  readonly screen?: ScreenChoice | undefined
}

/** A field the developer put over the list. */
export interface DeclaredField {
  /** The id of the attribute. */
  readonly id: string
  readonly kind: ConditionKind
  readonly title?: LocalizedString | undefined
}

/** One field over the list. */
export interface ScreenField {
  readonly column: FieldColumn
  /** The kind of condition an empty field asks for. */
  readonly kind: ConditionKind
  /**
   * The title the person gave it, else the declared one; `undefined` — it is
   * called as its column.
   */
  // Назву колонки складає господар: у неї ключ перекладу застосунку, і
  // `translate` за ним перекрив би назву, яку дала людина.
  readonly title: string | LocalizedString | undefined
}

/** The fields a person chooses from. */
export interface OfferedFields {
  /** Every column that may have a field. */
  readonly available: readonly FieldColumn[]
  /** The fields shown until the person chooses. */
  readonly declared: readonly DeclaredField[]
  /** The kinds the form can enter a value for, the usual one first. */
  kindsOf(this: void, column: FieldColumn): readonly ConditionKind[]
}

/** Порядок, який діє: вибраний, а доки людина складу не чіпала — оголошений. */
const orderOf = (
  { declared }: OfferedFields,
  screen: ScreenChoice | undefined
): readonly string[] => screen?.fields ?? declared.map(({ id }) => id)

/**
 * The fields over the list. An id this build does not offer is not shown; with
 * none of them known there are no fields: an empty place explains itself.
 */
export function screenFields(
  offered: OfferedFields,
  screen: ScreenChoice | undefined
): readonly ScreenField[] {
  const columns = new Map(
    offered.available.map((column) => [column.attribute.id, column])
  )
  const declared = new Map(offered.declared.map((one) => [one.id, one]))
  return orderOf(offered, screen).flatMap((id) => {
    const column = columns.get(id)
    if (column === undefined) return []
    const kinds = offered.kindsOf(column)
    const own = declared.get(id)
    // Вид, якого реквізит уже не має, поступається наступному.
    const kind =
      [screen?.kinds?.[id], own?.kind].find(
        (one) => one !== undefined && kinds.includes(one)
      ) ?? kinds[0]
    return kind === undefined
      ? []
      : [{ column, kind, title: screen?.titles?.[id] ?? own?.title }]
  })
}

/** A change of the choice; laid twice, it gives the same. */
type Change = (latest: ListTableChoice) => ListTableChoice

/**
 * The change that shows `next` over a list whose choice is `now`: the first one
 * writes the whole order, the declared fields too. The fields this build does
 * not know keep their places.
 */
// Порядок рахуємо в мить натиску: чому — біля `showing` колонок.
export function showingFields(
  offered: OfferedFields,
  now: ListTableChoice,
  next: readonly FieldColumn[]
): Change {
  const known = idsOf(
    offered.available.filter((column) => offered.kindsOf(column).length > 0)
  )
  const order = withUnknown(
    known,
    [...idsOf(next)],
    orderOf(offered, now.screen)
  )
  return (latest) => ({
    ...latest,
    screen: {
      ...latest.screen,
      fields: withUnknown(known, order, orderOf(offered, latest.screen)),
    },
  })
}

/** The change that sets the kind of condition of a field; the order stays. */
export const settingKind =
  (id: string, kind: ConditionKind): Change =>
  (latest) => ({
    ...latest,
    screen: {
      ...latest.screen,
      kinds: { ...latest.screen?.kinds, [id]: kind },
    },
  })

/**
 * The change that sets the title of a field, one line within the limit; an
 * empty one returns the usual title. The order stays.
 */
export function settingTitle(id: string, text: string): Change {
  const title = titleLine(text)
  return (latest) => {
    const others = Object.entries(latest.screen?.titles ?? {}).filter(
      ([one]) => one !== id
    )
    return {
      ...latest,
      screen: {
        ...latest.screen,
        titles: Object.fromEntries(
          title === "" ? others : [...others, [id, title]]
        ),
      },
    }
  }
}

/** The change that returns the declared fields with their kinds and titles. */
export const withoutScreen: Change = (latest) => ({
  ...latest,
  screen: undefined,
})

/** The title as the schema takes it: one line within the limit, no outer spaces. */
// За хибну назву схема відмовила б усьому тілу.
export const titleLine = (text: string): string =>
  text
    .replace(/[\n\r\u2028\u2029]+/g, " ")
    .trim()
    .slice(0, REPORT_TITLE_MAX)
    // Межа не має розрізати символ із двох частин.
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd()

/** The fields as a body holds them; `undefined` — nothing is chosen. */
export function screenBody(
  screen: ScreenChoice | undefined
): ScreenChoice | undefined {
  const { fields, kinds, titles } = screen ?? {}
  const body: ScreenChoice = {
    // Порожній порядок — вибір, а порожні види й назви — ні.
    ...(fields && { fields }),
    ...(isFilled(kinds) && { kinds }),
    ...(isFilled(titles) && { titles }),
  }
  return isFilled(body) ? body : undefined
}

const isFilled = (named: object | undefined): boolean =>
  named !== undefined && Object.keys(named).length > 0
