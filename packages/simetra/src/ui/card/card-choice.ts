import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react"
import type { DataRuntime } from "simetra/data"
import type { CatalogEntry, CatalogIndex, TableChoice } from "simetra/model"
import {
  NO_WIDTHS,
  tableBody,
  useChoiceWriter,
  useSession,
  useTableChoice,
  type ChoiceForm,
  type ChoiceProblem,
  type ChoiceWriter,
  type ColumnWidths,
  type ListChoice,
  type Session,
} from "../list/list-choice"
import { SECTION_LOOK } from "../list/table-look"
import type { OfferedColumns } from "../list/list-columns"
import {
  ChosenDocument,
  type ChosenDocumentChoice,
} from "../settings/chosen-document"
import { preloadChoice } from "../settings/preload-choice"

/*
 * Вибір людини для табличних частин картки (docs/architecture/interface-settings.md):
 * один документ на об'єкт і один його писар на картку. Таблиця бере лише свій
 * зріз: два писарі одного тіла перекривали б зміни один одного.
 */

/** Вибір за id табличної частини; id, якого ця збірка не знає, лишається. */
type CardChoice = Readonly<Partial<Record<string, TableChoice>>>

const CARD_FORM: ChoiceForm<"cardVariant", CardChoice> = {
  empty: {},
  read: (body) => body.sections,
  write: (choice) => {
    const sections = Object.entries(choice).flatMap(([id, one]) => {
      const body = one && tableBody(one)
      return body === undefined ? [] : [[id, body] as const]
    })
    return sections.length === 0
      ? undefined
      : {
          kind: "cardVariant",
          format: 2,
          sections: Object.fromEntries(sections),
        }
  },
}

interface CardTables {
  readonly writer: ChoiceWriter<CardChoice>
  /** Ширини, які нічому зберегти, за id частини: таблиця зникає з вкладкою. */
  readonly session: Session<Readonly<Partial<Record<string, ColumnWidths>>>>
}

const CardTablesContext = createContext<CardTables | undefined>(undefined)

const NOTHING_CHOSEN: TableChoice = {}

/**
 * Reads the columns the person chose for the tabular sections of a card, for a
 * route loader, so the tables open with them at once; an object without
 * sections reads nothing. It never rejects: without the choice the card opens
 * all the same.
 */
export const preloadCardTables = async (
  runtime: DataRuntime,
  entry: CatalogEntry,
  catalog: CatalogIndex
): Promise<void> => {
  if (entry.tabularSections.length === 0) return
  await preloadChoice(runtime, catalog, "cardVariant", entry.id)
}

/** Holds the choice for every section table under it: one for a card. */
export function CardTablesProvider(props: {
  entry: CatalogEntry
  children: ReactNode
}): ReactNode {
  const { entry, children } = props
  if (entry.tabularSections.length === 0) return children
  return createElement(ChosenDocument<"cardVariant">, {
    kind: "cardVariant",
    target: entry.id,
    anew: false,
    children: (choice) => createElement(CardOwner, { choice, children }),
  })
}

function CardOwner(props: {
  choice: ChosenDocumentChoice<"cardVariant">
  children: ReactNode
}): ReactElement {
  const writer = useChoiceWriter(props.choice, CARD_FORM)
  const session = useSession<CardTables["session"]["shown"]>({})
  const { problem } = writer
  return createElement(
    CardTablesContext.Provider,
    {
      value: {
        writer: { ...writer, problem: problem && resetsAll(problem, session) },
        session,
      },
    },
    props.children
  )
}

/** Пошкоджене тіло одне на картку: з ним ідуть ширини всіх її таблиць. */
const resetsAll = (
  problem: ChoiceProblem,
  session: CardTables["session"]
): ChoiceProblem =>
  problem.kind === "damaged"
    ? {
        kind: "damaged",
        reset() {
          session.set({})
          problem.reset()
        },
      }
    : problem

/**
 * What the person chose for the table of a section, by the id of the section.
 * `offered` is a stable value. Works anywhere under the card; the `problem` is
 * of the whole card, so every section tells the same one.
 */
export function useSectionChoice(
  section: string,
  offered: OfferedColumns
): ListChoice {
  // Таблиця секції стоїть лише в картці об'єкта, який секції має.
  const { writer, session } = useContext(CardTablesContext)!
  const { change: changeCard, now: cardNow, save } = writer

  const change = useMemo(
    (): ChoiceWriter<TableChoice>["change"] =>
      changeCard &&
      ((next, when) =>
        changeCard(
          (latest) => ({
            ...latest,
            [section]: next(latest[section] ?? NOTHING_CHOSEN),
          }),
          when
        )),
    [changeCard, section]
  )
  const chosenNow = useCallback(
    () => cardNow()[section] ?? NOTHING_CHOSEN,
    [cardNow, section]
  )
  const { now: allNow, set: setAll } = session
  const now = useCallback(
    () => allNow()[section] ?? NO_WIDTHS,
    [allNow, section]
  )
  const set = useCallback(
    (widths: ColumnWidths) => setAll({ ...allNow(), [section]: widths }),
    [allNow, setAll, section]
  )
  // Вкладку закрито, а картка стоїть: зміна не чекає паузи й без таблиці.
  useEffect(() => () => save(), [save])

  return useTableChoice(
    offered,
    {
      state: writer.state && (writer.state[section] ?? NOTHING_CHOSEN),
      now: chosenNow,
      problem: writer.problem,
      change,
      save,
    },
    { shown: session.shown[section] ?? NO_WIDTHS, now, set },
    SECTION_LOOK
  )
}
