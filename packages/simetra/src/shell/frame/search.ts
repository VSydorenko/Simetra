import { useRouter } from "@tanstack/react-router"
import { FilePlus2, Search, SunMoon } from "lucide-react"
import {
  createElement,
  Fragment,
  useCallback,
  useEffect,
  useState,
  type ReactElement,
} from "react"
import { useRow } from "simetra/data/react"
import {
  CreateMenu,
  Palette,
  useBasedOnOffers,
  useDeviceSetting,
  useNavigation,
  useTexts,
  type PaletteGroup,
  type PaletteItem,
  type PaletteObject,
} from "simetra/ui"
import { findRoute } from "../navigation"
import { RECORD_PANEL } from "../record-window"
import type { Frame } from "./define"
import {
  useSections,
  type Section,
  type SectionObject,
  type SectionRegister,
  type SectionReport,
} from "./hooks"
import {
  usePaletteRecords,
  useShownRecord,
  type PaletteRecord,
} from "./records"

type Link = SectionObject | SectionRegister | SectionReport

/** Пункти розділу разом із вкладеними; назва — найближчого розділу. */
const placed = (
  section: Section
): { readonly item: Link; readonly over: string }[] =>
  section.items.flatMap((item) =>
    item.type === "subsystem" ? placed(item) : [{ item, over: section.title }]
  )

/** Лише об'єкти: у звіті ні шукати запису, ні створити його. */
const objectsOf = (all: ReturnType<typeof placed>): SectionObject[] =>
  all.flatMap(({ item }) => (item.type === "object" ? [item] : []))

/** Пункти меню, кожен раз, хоч у скількох розділах він стоїть. */
function useMenuItems(frame: Frame) {
  const all = useSections(frame).flatMap(placed)
  return [
    ...new Map(
      [...all].reverse().map((one) => [one.item.object, one])
    ).values(),
  ].reverse()
}

/** «Create» of the bar: the objects of the menu, in its order. */
export function FrameCreate({ frame }: { frame: Frame }): ReactElement {
  return createElement(CreateMenu, {
    objects: objectsOf(useMenuItems(frame)),
  })
}

// Вікно чи питання вже веде розмову: друге поверх нього її перебило б. Закрите
// рідне вікно лишається в розмітці. Панель запису розмови не веде: сторінка
// поруч із нею жива, а кнопку пошуку вона закриває.
const OPEN_DIALOG = `[role="dialog"]:not(${RECORD_PANEL}), [role="alertdialog"], dialog[open]`

/** The search of the bar: its button, `Ctrl K` and the palette. */
export function FrameSearch({ frame }: { frame: Frame }): ReactElement {
  const { message } = useTexts()
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isShortcut(event) || event.defaultPrevented) return
      // Браузер інакше повів би людину в рядок адреси.
      event.preventDefault()
      if (event.repeat) return
      setOpen((now) => !now && document.querySelector(OPEN_DIALOG) === null)
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [])
  return createElement(
    Fragment,
    null,
    createElement(
      "button",
      {
        type: "button",
        className: "simetra-frame-search",
        "data-action": "search",
        "aria-haspopup": "dialog",
        "aria-keyshortcuts": "Control+K Meta+K",
        onClick: () => setOpen(true),
      },
      createElement(Search, { size: 16, "aria-hidden": true }),
      createElement(
        "span",
        { className: "simetra-frame-search__text" },
        message("palette.open")
      ),
      createElement(
        "kbd",
        { className: "simetra-frame-search__key", "aria-hidden": true },
        "Ctrl K"
      )
    ),
    createElement(FramePalette, { frame, open, onClose: close })
  )
}

// Клавіша, а не літера: в українській розкладці на ній «л».
const isShortcut = (event: KeyboardEvent) =>
  (event.ctrlKey || event.metaKey) &&
  !event.altKey &&
  !event.shiftKey &&
  (event.code === "KeyK" || event.key.toLowerCase() === "k")

const THEMES = ["light", "dark", "system"] as const

/** Рядки записів із назвою: без неї рядок нічого людині не каже. */
const recordLines = (
  group: string,
  records: readonly PaletteRecord[]
): PaletteItem[] =>
  records.flatMap(({ object, key, title, objectTitle, icon, open }) =>
    title.state === "named"
      ? [
          {
            // Той самий запис може стояти ще й серед збігів.
            id: `${group}:${object}:${key}`,
            title: title.text,
            note: objectTitle,
            icon,
            run: open,
          },
        ]
      : []
  )

/**
 * «Створити: …» за записом на екрані. Незбережене в ньому питає сторож виходу, як
 * за кожного іншого переходу; те, чого зараз не можна, палітра не показує.
 */
function useCreatesFrom(frame: Frame, open: boolean) {
  const shown = useShownRecord()
  const record =
    open && shown !== undefined && frame.objects.has(shown.object)
      ? shown
      : undefined
  const entry = record && frame.objects.get(record.object)
  const basis = entry?.basisOf === undefined ? undefined : record
  const { row } = useRow({
    object: basis?.object ?? [...frame.objects.keys()][0]!,
    id: basis?.key ?? null,
  })
  return useBasedOnOffers(entry, row).filter(
    ({ reason }) => reason === undefined
  )
}

function FramePalette(props: {
  frame: Frame
  open: boolean
  onClose: () => void
}): ReactElement {
  const { frame, open, onClose } = props
  const { message } = useTexts()
  const router = useRouter()
  const navigation = useNavigation()
  const all = useMenuItems(frame)
  const { openPages, recent } = usePaletteRecords(frame)
  const [theme, setTheme] = useDeviceSetting("theme")
  const themes = THEMES.filter((one) => one !== theme).map(
    (one): PaletteItem => ({
      id: `theme:${one}`,
      title: `${message("appearance.theme")}: ${message(`appearance.${one}`)}`,
      icon: SunMoon,
      run: () => setTheme(one),
    })
  )
  const creates = useCreatesFrom(frame, open).map(
    ({ id, title, create }): PaletteItem => ({
      id: `create-from:${id}`,
      title,
      icon: FilePlus2,
      run: create,
    })
  )
  const go = (to: string, search?: object) =>
    void router.navigate({ to, search } as never)
  const sections: PaletteGroup = {
    id: "sections",
    title: message("palette.sections"),
    lines: all.map(({ item, over }) => ({
      id: `section:${item.object}`,
      title: item.title,
      note: over,
      icon: item.icon,
      run: () => go(item.to, item.type === "report" ? item.search : undefined),
    })),
  }
  const items = objectsOf(all)
  const objects = items.map(({ object, title, icon, to }): PaletteObject => ({
    object,
    title,
    icon,
    openCard:
      findRoute(router, "simetraCard", object) === undefined
        ? undefined
        : (key) => navigation.openCard(object, key, { page: true }),
    openList: (text) => go(to, { q: text }),
  }))
  // Людина найчастіше шукає в тому, що перед нею.
  const here = items.findIndex(({ current }) => current !== undefined)
  if (here > 0) objects.unshift(...objects.splice(here, 1))
  return createElement(Palette, {
    open,
    onClose,
    commands: [...creates, ...themes],
    openPages: recordLines("open", openPages),
    recent: recordLines("recent", recent),
    groups: [sections],
    objects,
  })
}
