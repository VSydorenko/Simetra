import { Plus, Search, X } from "lucide-react"
import {
  createElement,
  Fragment,
  useEffect,
  useRef,
  useState,
  type ReactElement,
} from "react"
import { useCatalogIndex } from "../catalog"
import { useSingularTitles } from "../card/record-heading"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import {
  CommandBox,
  type CommandGroup,
  type CommandLine,
} from "../primitives/command-box"
import { Dialog } from "../primitives/dialog"
import { useRecordTitle } from "../record-title"
import { useOfferedCreates, type OfferedObject } from "./create-menu"
import { useRecordMatches } from "./record-matches"

/** A line of a group: what it is called and what it does. */
export interface PaletteItem extends CommandLine {
  /** Runs when the palette is closed and the focus is back where it was. */
  readonly run: (this: void) => void
}

/** Lines the palette finds by any part of the title. */
export type PaletteGroup = CommandGroup<PaletteItem>

/** An object the palette creates, finds records of and searches the list of. */
export interface PaletteObject extends OfferedObject {
  /** The title of the object, as in the menu. */
  readonly title: string
  /** Opens a found record; without it the records are not searched. */
  readonly openCard?: ((this: void, key: string) => void) | undefined
  /** Opens the list with this searched text; without it there is no such line. */
  readonly openList?: ((this: void, text: string) => void) | undefined
}

export interface PaletteProps {
  open: boolean
  onClose(this: void): void
  /** After the commands «Create»; always there while nothing is typed. */
  commands: readonly PaletteItem[]
  /** The record pages the user keeps open, the last used first. */
  openPages: readonly PaletteItem[]
  /** The records opened last, the latest first: shown while nothing is typed. */
  recent: readonly PaletteItem[]
  /** The groups of the application, the sections of its menu. */
  groups: readonly PaletteGroup[]
  /** In the order they matter: the first ones are searched first. */
  objects: readonly PaletteObject[]
}

/** Скільки рядків групи видно без тексту; за текстом — усі збіги. */
const LINES_IDLE_MAX = 5
/** Скільки списків пропонують пошук. */
const LISTS_MAX = 5

/**
 * One input that finds a command, a section of the application or a record, in
 * a window over the page. Keep it mounted and change `open`. What is typed and
 * found lives only while it is open.
 */
export function Palette(props: PaletteProps): ReactElement | null {
  const { open, onClose, ...content } = props
  const chosen = useRef<() => void>(undefined)
  // Дія — коли вікна вже немає, а фокус повернувся: питання про незбережене
  // вертає його туди, де він був. Base UI вертає фокус мікрозадачею того самого
  // коміту, тож наша стає за нею.
  useEffect(() => {
    const run = chosen.current
    chosen.current = undefined
    if (!open && run !== undefined) queueMicrotask(run)
  }, [open])
  if (!open) return null
  return createElement(OpenPalette, {
    ...content,
    onClose,
    onChoose: (item) => {
      chosen.current = item.run
      onClose()
    },
  })
}

function OpenPalette(
  props: Omit<PaletteProps, "open"> & {
    onChoose: (this: void, item: PaletteItem) => void
  }
): ReactElement {
  const { openPages, recent, groups, objects, onClose, onChoose } = props
  const { message } = useTexts()
  const { byRef } = useCatalogIndex()
  const recordTitle = useRecordTitle()
  const singular = useSingularTitles()
  const creates = useOfferedCreates(objects)
  const [typed, setTyped] = useState("")
  const text = typed.trim()
  const matches = useRecordMatches(
    objects.flatMap((one) => {
      const entry = byRef.get(one.object)
      return entry === undefined
        ? []
        : [{ ...one, entry, opens: one.openCard !== undefined }]
    }),
    text
  )

  const created = creates.map(
    ({ object, title, reason, create }): PaletteItem => ({
      id: `create:${object}`,
      title: `${message("action.create")}: ${title}`,
      icon: Plus,
      disabled: reason,
      run: create,
    })
  )
  const records = matches.found.flatMap(({ target, row }): PaletteItem[] => {
    const title = recordTitle(row, target.entry)
    return title === undefined
      ? []
      : [
          {
            id: `record:${target.object}:${row.key}`,
            title,
            note: singular(target.entry),
            icon: target.icon,
            run: () => target.openCard?.(row.key),
          },
        ]
  })
  const searchable =
    text === ""
      ? []
      : matches.readable
          .filter(
            ({ entry, openList }) =>
              openList !== undefined && entry.search !== undefined
          )
          .slice(0, LISTS_MAX)
  const isInside = searchable.some(
    ({ entry }) => entry.search?.mode === "contains"
  )
  const lists = searchable.map(
    ({ object, title, entry, openList }): PaletteItem => ({
      id: `list:${object}`,
      title: `${message("palette.searchFor")} «${text}» ${message("palette.inList")}: ${title}`,
      note:
        entry.search?.mode === "contains"
          ? message("palette.inside")
          : undefined,
      icon: Search,
      run: () => openList?.(text),
    })
  )
  const recordsGroup: PaletteGroup = {
    id: "records",
    title: message(text === "" ? "frame.recent" : "palette.records"),
    lines: text === "" ? named(recent, text) : records,
  }
  const sections = groups.map((group) => ({
    ...group,
    lines: named(group.lines, text),
  }))
  const shown: PaletteGroup[] = [
    {
      id: "commands",
      title: message("palette.commands"),
      // Межа — лише для «Створити»: команди рамки інакше зникли б за ними.
      lines: [
        ...named(created, text),
        ...(text === "" ? props.commands : named(props.commands, text)),
      ],
    },
    {
      id: "open",
      title: message("frame.open"),
      lines: named(openPages, text),
    },
    // Збіги приходять після паузи: над розділами вони зсунули б рядок під `Enter`.
    ...(text === ""
      ? [recordsGroup, ...sections]
      : [...sections, recordsGroup]),
    { id: "lists", title: message("palette.lists"), lines: lists },
  ]
  const isEmpty = shown.every(
    ({ id, lines }) => id === "lists" || lines.length === 0
  )
  const status =
    matches.state === "loading"
      ? message("state.loading")
      : matches.state === "failed"
        ? createElement(
            Fragment,
            null,
            message("ref.failed"),
            " ",
            createElement(
              Button,
              { "data-action": "retry", onClick: matches.retry },
              message("action.retry")
            )
          )
        : [
            text === ""
              ? undefined
              : matches.state === "idle"
                ? message("palette.tooShort")
                : // Прочитане могло відсіятися все: «нічого» — неправда.
                  isEmpty && !matches.isCut
                  ? message(isInside ? "palette.onlyStart" : "ref.noMatches")
                  : undefined,
            matches.isPart ? message("palette.rest") : undefined,
          ]
            .filter((one) => one !== undefined)
            .join(" ")
  return createElement(
    Dialog,
    { label: message("palette.label"), placement: "top", onClose },
    createElement(CommandBox<PaletteItem>, {
      label: message("palette.label"),
      placeholder: message("palette.placeholder"),
      text: typed,
      onType: setTyped,
      groups: shown,
      onRun: onChoose,
      status,
      // На телефоні вікно на весь екран: повз нього не натиснути.
      aside: createElement(
        "span",
        { className: "simetra-command__close" },
        createElement(
          Button,
          { variant: "ghost", "data-action": "close", onClick: onClose },
          createElement(X, { size: "1.25em", "aria-hidden": true }),
          createElement(
            "span",
            { className: "simetra-hidden-text" },
            message("action.close")
          )
        )
      ),
    })
  )
}

/** Рядки, назва яких має текст будь-де. */
function named(
  lines: readonly PaletteItem[],
  text: string
): readonly PaletteItem[] {
  if (text === "") return lines.slice(0, LINES_IDLE_MAX)
  const wanted = text.toLowerCase()
  return lines.filter(({ title }) => title.toLowerCase().includes(wanted))
}
