import {
  createContext,
  createElement,
  useContext,
  useEffect,
  type ReactElement,
} from "react"
import type { CatalogEntry, CatalogEntryAttribute } from "simetra/model"
import { NewCardWindow } from "../card/new-card-window"
import { useCreateOffer } from "../list/create-button"
import { PickWindow } from "../list/pick-window"
import { namesFolder } from "../folder"
import { useTexts } from "../messages"
import { ComboboxActions, type ComboboxAction } from "../primitives/combobox"
import { useNewRecordScope } from "../selected-scope"
import {
  newTargetValues,
  refQuery,
  refRowTest,
  sharedScope,
  type EditedRecord,
  type RowScope,
} from "./ref-search"

/*
 * Вікна поля посилання: вибір зі списку й новий запис. Що стоїть у полі, вирішує
 * саме поле; тут — лише які вікна відкриті й чим вони звужені.
 */

/** Стільки вікон поле ставить над своєю карткою; далі — лише швидкий перелік. */
const MAX_WINDOWS = 2

/** How many windows of reference fields the content already stands in. */
export const WindowsBelow = createContext(0)

/** Whether a field here may open a window. */
export const useWindowsAllowed = (): boolean =>
  useContext(WindowsBelow) < MAX_WINDOWS

/**
 * The fields inside open no window while `when`: the page is about to change,
 * and a window would go with it. Render it all the time and change `when`.
 */
export function WithoutWindows(props: {
  when: boolean
  children: ReactElement
}): ReactElement {
  const below = useContext(WindowsBelow)
  return createElement(
    WindowsBelow.Provider,
    { value: props.when ? MAX_WINDOWS : below },
    props.children
  )
}

export const PICK: ComboboxAction = { action: "pick" }
const CREATE: ComboboxAction = { action: "create" }

/** The windows of a field that are open: `create` stands over `pick`. */
export interface OpenedWindows {
  /** The list to pick from; the text its search opened with. */
  readonly pick?: string
  /** The form of a new record; the name it opened with. */
  readonly create?: string
}

interface TargetOfField {
  attribute: CatalogEntryAttribute
  entry: CatalogEntry
  rowScope: RowScope | null | undefined
}

/** «Pick from the list» and «Create» under the matches of a field. */
export function RefActions({
  attribute,
  entry,
  rowScope,
  text,
  from,
}: TargetOfField & {
  text: string
  /** The place after the matches. */
  from: number
}): ReactElement {
  const { message } = useTexts()
  const folder = namesFolder(attribute, entry)
  const offer = useCreateOffer(
    `${entry.kind}.${entry.name}`,
    entry,
    sharedScope(attribute, entry, rowScope),
    { folder }
  )
  const name = text.trim()
  const create = message(folder ? "action.createFolder" : "action.create")
  return createElement(ComboboxActions, {
    from,
    items: [
      { action: PICK, label: message("ref.pickFromList") },
      // Поки натиснути не можна, причину каже кнопка у вікні вибору.
      ...(offer === undefined || offer.reason !== undefined
        ? []
        : [
            {
              action: CREATE,
              label: name === "" ? create : `${create} «${name}»`,
            },
          ]),
    ],
  })
}

/** The open windows of a field. */
export function RefWindows(
  props: TargetOfField & {
    record: EditedRecord
    /** The key the field holds. */
    current: string | null
    opened: OpenedWindows
    onOpened(next: OpenedWindows): void
    /** The key of the row picked or created. */
    onKey(key: string): void
    /** The last window is closed without a key. */
    onClose(): void
  }
): ReactElement | null {
  const { attribute, entry, rowScope, record, current } = props
  const { onOpened, onKey, onClose } = props
  const { pick, create } = props.opened
  const { message } = useTexts()
  const below = useContext(WindowsBelow)
  const object = `${entry.kind}.${entry.name}`
  // Тут, а не у вікні: вибраного скоупу всередині вікна вибору не видно.
  const { scope } = useNewRecordScope(
    entry,
    sharedScope(attribute, entry, rowScope)
  )
  const rows = refQuery(attribute, entry, rowScope, "", record)
  const fits = refRowTest(attribute, entry, rowScope, record)
  // Скоуп рядка став невідомий: без його умови вікно показало б чужі рядки.
  const lost = pick !== undefined && rows.state !== "query"
  useEffect(() => {
    if (lost) onClose()
  })
  if (rows.state !== "query" && pick !== undefined) return null
  const form =
    create === undefined
      ? null
      : createElement(
          WindowsBelow.Provider,
          { value: below + (pick === undefined ? 1 : 2) },
          createElement(NewCardWindow, {
            object,
            initial: newTargetValues(
              attribute,
              entry,
              rowScope,
              record,
              create
            ),
            scope,
            onCreated: onKey,
            onClose: pick === undefined ? onClose : () => onOpened({ pick }),
          })
        )
  if (pick === undefined) return form
  return createElement(
    WindowsBelow.Provider,
    { value: below + 1 },
    createElement(
      PickWindow,
      {
        object,
        where: rows.state === "query" ? rows.where : undefined,
        text: pick,
        current,
        onPick: onKey,
        refusal: (row) => (fits(row) ? undefined : message("ref.notOffered")),
        onCreate:
          below + 2 > MAX_WINDOWS
            ? undefined
            : (text) => onOpened({ pick, create: text }),
        folder: namesFolder(attribute, entry),
        scope,
        onClose,
      },
      form
    )
  )
}
