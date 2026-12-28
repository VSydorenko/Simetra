import {
  createElement,
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react"
import { useWriter } from "simetra/data/react"
import {
  LIMIT_REASONS,
  reportName,
  reportLookOf,
  reportRequestSettings,
  reportSettingsRefusals,
  reportSettingsSchema,
  type LocalizedString,
} from "simetra/model"
import { draftOwner, type MessageKey } from "simetra/ui/model"
import { QuestionDialog } from "../../card/question-dialog"
import { useCatalogIndex } from "../../catalog"
import { useExitQuestion } from "../../exit-question"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { Dialog } from "../../primitives/dialog"
import { Tabs } from "../../primitives/tabs"
import { actionColumns, reportColumns } from "../report-fields"
import { screenOf } from "../screen-filters"
import type { ReportScreen } from "../use-report-screen"
import { FiltersTab } from "./filter-tabs"
import { FieldWindow } from "./field-window"
import { RulesTab, type RuleStart } from "./rules-tab"
import {
  addRule,
  setStructure,
  type LookRule,
  type SettingsDraft,
} from "./settings-draft"
import {
  LookTab,
  MeasuresTab,
  OrderTab,
  type SettingsRefusal,
} from "./settings-tabs"
import { PartPane, PlacePane, type PartAside } from "./selected-pane"
import {
  REPORT_KEY,
  structureKeyAt,
  structureOf,
  structureRefusal,
  structureWith,
  withKeys,
  withoutKeys,
  type StructureInsert,
  type StructureItem,
} from "./structure"
import { limitText, StructureTree } from "./structure-tree"
import { Note, useTableNames } from "./tab-parts"
import { useFieldChoices, useStructureFaces } from "./use-structure"

const REASONS: Readonly<Record<string, MessageKey>> = {
  [LIMIT_REASONS.reportBlocksBalance]: "report.blocksBalance",
  [LIMIT_REASONS.reportRecorderUnavailable]: "report.refusedRecorder",
  [LIMIT_REASONS.reportRecorderBalance]: "report.refusedBalance",
}

const PART_TABS = ["filters", "measures", "order"]
/** Вкладка, на якій стоїть частина налаштувань усього звіту. */
const TAB_OF: Readonly<Record<string, string>> = {
  ...{ measures: "measures", order: "order" },
}
const tabOf = ({ path }: SettingsRefusal): string | undefined =>
  path[0] === "parts" ? undefined : (TAB_OF[String(path[0])] ?? "filters")

/** Чого бракує формі, словами: решту вибір людини не дає зібрати. */
function formText(
  path: readonly PropertyKey[],
  rule: unknown
): readonly [MessageKey, isInPlace?: boolean] {
  if (rule === "report.part-empty" && path[2] === "cols")
    return ["report.colsEmpty", true]
  if (rule === "report.crossings") return ["report.tooManyBranches"]
  if (rule === "report.variant-empty") return ["report.noMeasures"]
  if (rule === "report.limits" && path.at(-1) === "measures")
    return ["report.measuresLimit"]
  return ["report.refused"]
}

/** Чому звіт копії не візьме: спершу форма, тоді той самий суд, що в запиті. */
function useRefusals(
  { entry, fixed }: ReportScreen,
  { settings }: SettingsDraft
): readonly SettingsRefusal[] {
  const { message } = useTexts()
  const catalog = useCatalogIndex()
  return useMemo(() => {
    const form = reportSettingsSchema.safeParse(settings)
    const issues =
      form.error?.issues.map((issue): SettingsRefusal => {
        const { path } = issue
        const rule =
          issue.code === "custom" ? issue.params?.["rule"] : undefined
        const [text, isInPlace = false] = formText(path, rule)
        return { path, text: message(text), isInPlace }
      }) ?? []
    if (issues.some((one) => one.isInPlace !== true)) return issues
    const of = { report: entry, catalog }
    const columns = reportColumns(of)
    // Закріплений відбір іде в кожен запит, тож судиться з рештою; його місце —
    // після вибраних, і шлях відмови вказує на вкладку відборів.
    const asked = {
      ...settings,
      // Порожні колонки ще заповнюють, а решту судимо й тим часом.
      parts: settings.parts.map(({ cols = [], ...part }) => ({
        ...{ ...part, ...(cols.length === 0 ? {} : { cols }) },
      })),
      ...(fixed.length === 0
        ? {}
        : { filters: [...(settings.filters ?? []), ...fixed] }),
    }
    const judged = reportSettingsRefusals(entry, reportRequestSettings(asked), {
      columns,
      recorderAvailable: actionColumns(of).size === columns.size,
      // Мова не впливає на те, чи прийме умову обчислювач.
      sortLanguage: "en",
    }).map(({ path, reason }) => ({
      path,
      text: message(REASONS[reason ?? ""] ?? "report.refused"),
    }))
    return [...issues, ...judged]
  }, [entry, catalog, settings, fixed, message])
}

/** Як зветься вибір поля: він каже, куди поле стане. */
function insertTitle(insert: StructureInsert, item: StructureItem): MessageKey {
  if (insert === "above") return "report.addAbove"
  if (insert === "instead") return "report.replaceField"
  if (insert === "newTable") return "report.newTableField"
  if (insert === "newList" || item.kind === "report")
    return "report.newListField"
  if (item.kind === "side")
    return item.side === "cols" ? "report.addToCols" : "report.addToRows"
  return "report.addField"
}

/** What the window opens with, when an action on a cell opened it. */
export interface SettingsStart {
  readonly rule: RuleStart
}

/**
 * All the settings of a report. It edits a copy: the report takes it with «Form»,
 * and any other way out changes nothing and asks first when something is changed.
 */
export function SettingsWindow(props: SettingsWindowProps): ReactElement {
  // Копія — чернетка людини: інша в тій самій вкладці починає зі свого вибраного.
  return createElement(SettingsCopy, {
    key: draftOwner(useWriter(), reportName(props.screen.entry), "settings"),
    ...props,
  })
}

interface SettingsWindowProps {
  screen: ReportScreen
  start?: SettingsStart | undefined
  onClose(this: void): void
}

function SettingsCopy(props: SettingsWindowProps): ReactElement {
  const { screen, start, onClose } = props
  const { choice, variant, name, apply, own } = screen
  const { message } = useTexts()
  const [initial] = useState<SettingsDraft>(() => ({
    settings: {
      ...choice.settings,
      parts: withKeys(choice.settings.parts),
    },
    off: choice.off ?? [],
    look: {
      ...reportLookOf(variant, choice.look),
      screen: screenOf(screen.entry, variant, choice),
    },
  }))
  const [draft, setDraft] = useState(initial)
  const [tab, setTab] = useState(start === undefined ? "filters" : "rules")
  const all = useRefusals(screen, draft)
  // Щойно додане ще не помилка: чого йому бракує, сказано на місці, а відмовою це
  // стає, коли людина хоче сформувати.
  const [isAsked, setAsked] = useState(false)
  if (isAsked && all.every(({ isInPlace }) => isInPlace !== true))
    setAsked(false)
  const refusals = isAsked ? all : all.filter((one) => one.isInPlace !== true)
  const names = useTableNames(screen, draft)
  const [chosen, setChosen] = useState(REPORT_KEY)
  const [partTab, setPartTab] = useState("measures")
  /** Куди людина зараз добирає поле. */
  const [inserting, setInserting] = useState<StructureInsert>()
  const region = useRef<HTMLDivElement>(null)
  // Кнопка нижньої частини, з якої добирали поле, зникає разом із вибраним: фокус,
  // який вікно вибору вже не має кому вернути, стає на нове поле. Після черги, у
  // якій його вертає саме вікно.
  useEffect(() => {
    if (inserting !== undefined) return
    const after = setTimeout(() => {
      if (document.activeElement?.contains(region.current) === true)
        region.current
          ?.querySelector<HTMLElement>(
            '[role="treeitem"][aria-selected="true"]'
          )
          ?.focus()
    })
    return () => clearTimeout(after)
  }, [inserting])
  const aside = useRef(new Map<string, PartAside>())
  const titles = useRef(new Map<string, LocalizedString>())
  const { parts } = draft.settings
  const items = useMemo(() => structureOf(parts), [parts])
  const item = items.get(chosen) ?? items.get(REPORT_KEY)!
  const choices = useFieldChoices(screen)
  const faceOf = useStructureFaces(screen, choices, names, parts, refusals)
  // Недописана дата копії ще не дійшла: формувати з попередньою не можна.
  const periodReady = useRef(true)
  // Правило, набране й не додане: «Сформувати» бере і його; `null` — набране
  // помилкове, і без нього форми не буде: мовчки зникнути воно не може.
  const [pending, setPending] = useState<LookRule | null>()
  const isChanged =
    pending !== undefined || JSON.stringify(draft) !== JSON.stringify(initial)
  const changed = useRef(isChanged)
  changed.current = isChanged
  const question = useExitQuestion({
    atRisk: () => (changed.current ? "unsaved" : "nothing"),
  })
  const close = () => question.exit(onClose)

  const tabProps = { screen, draft, refusals, onChange: setDraft }
  const tabs: readonly (readonly [string, MessageKey, ReactElement])[] = [
    [
      "filters",
      "report.filter",
      createElement(FiltersTab, {
        ...{ ...tabProps, choices },
        onReady: (ready) => void (periodReady.current = ready),
      }),
    ],
    ["measures", "report.measures", createElement(MeasuresTab, tabProps)],
    ["order", "report.order", createElement(OrderTab, tabProps)],
    [
      "rules",
      "report.rules",
      createElement(RulesTab, {
        ...{ ...tabProps, start: start?.rule, onPending: setPending },
      }),
    ],
    ["look", "report.look", createElement(LookTab, tabProps)],
  ]
  const refusalOf = (id: string) =>
    refusals.find((one) => tabOf(one) === id)?.text
  const showWhole = (id: string) => {
    setChosen(REPORT_KEY)
    setTab(id)
  }
  /** Застосоване вибране; `undefined` — вікно лишається й каже чому. */
  const form = () => {
    const [refused] = all
    if (refused !== undefined) {
      setAsked(true)
      const of = tabOf(refused)
      if (of !== undefined) return void showWhole(of)
      // Третій крок шляху частини — її вкладка; поля й колонки вкладки не мають.
      if (PART_TABS.includes(String(refused.path[2])))
        setPartTab(String(refused.path[2]))
      return void setChosen(structureKeyAt(parts, refused.path))
    }
    if (!periodReady.current) return void showWhole("filters")
    if (pending === null) return void showWhole("rules")
    onClose()
    const plain = { ...draft, settings: withoutKeys(draft.settings) }
    return apply(pending === undefined ? plain : addRule(plain, pending))
  }
  /** Перша відмова; коли таблиць кілька — і котрої вона. */
  const refusedText = () => {
    const [refused] = refusals
    if (refused === undefined) return undefined
    const { path, text } = refused
    // Так само, як у дереві: «Клієнт» без «Таблиця» — ще й поле.
    return path[0] !== "parts" || names.length < 2
      ? text
      : `«${names[Number(path[1])]!.title}»: ${text}`
  }
  const label = `${message("report.settingsTitle")}: ${name}`
  const { name: chosenName, refusal: chosenRefusal } = faceOf(item)
  /** Чому поле тут не стане; решту налаштувань судить «Сформувати». */
  const refusedField = (field: Parameters<typeof structureWith>[3]) => {
    const next = structureWith(parts, item.key, inserting!, field)
    const why = next && structureRefusal(draft.settings, next.parts)
    if (why === undefined) return undefined
    if (why.by !== "duplicate") return limitText(why.by, message)
    // Нове поле нижче — такого вже досить над ним, вище — воно стоїть під ним.
    if (!why.across)
      return message(
        why.key === next!.selected ? "report.twiceAbove" : "report.twiceBelow"
      )
    return message(
      "side" in item && item.side === "cols"
        ? "report.twiceRows"
        : "report.twiceCols"
    )
  }
  return createElement(
    Fragment,
    null,
    createElement(
      Dialog,
      { label, onClose: close },
      createElement(
        "div",
        {
          ref: region,
          ...{
            className: "simetra-settings",
            "data-region": "report-settings",
          },
        },
        createElement("h2", { className: "simetra-settings__name" }, label),
        createElement(StructureTree, {
          ...{ settings: draft.settings, selected: item.key, faceOf },
          onSelect: setChosen,
          onChange: (next) => {
            setDraft(setStructure(draft, next, false))
            setChosen(next.selected)
          },
          onInsert: setInserting,
        }),
        createElement(
          "div",
          { className: "simetra-settings__pane", "data-region": "selected" },
          // Лишається в DOM: недописані дата й правило живуть у своїх полях.
          createElement(
            "div",
            { hidden: item.kind !== "report" },
            createElement(
              "div",
              { className: "simetra-settings__head" },
              createElement("h3", null, message("report.wholeReport")),
              createElement(Note, null, message("report.wholeNote"))
            ),
            createElement(Tabs, {
              label: message("report.settingsTitle"),
              value: tab,
              onChange: setTab,
              items: tabs.map(([id, title, content]) => ({
                ...{ id, title: message(title), content, mark: refusalOf(id) },
              })),
            })
          ),
          item.kind === "report"
            ? null
            : item.kind === "part"
              ? createElement(PartPane, {
                  ...{ ...tabProps, key: item.key, item },
                  name: names[item.at]!.title,
                  ...{ tab: partTab, onTab: setPartTab, choices },
                  aside: aside.current,
                  titles: titles.current,
                })
              : createElement(PlacePane, {
                  ...{ key: item.key, item, name: chosenName },
                  refusal: chosenRefusal,
                  onInsert: () =>
                    setInserting(item.kind === "field" ? "instead" : "inside"),
                })
        ),
        createElement(
          "footer",
          { className: "simetra-settings__actions" },
          // Шлях один: спершу застосувати, тоді зберегти застосоване.
          own.canCreate
            ? createElement(
                Button,
                {
                  ...{ variant: "ghost", "data-action": "save-as" },
                  onClick: () => form() && own.ask("create"),
                },
                message("report.saveAsMore")
              )
            : null,
          createElement(
            "span",
            {
              ...{ role: "status", "data-part": "refusal" },
              className: "simetra-field__error",
            },
            refusedText()
          ),
          createElement(Button, { onClick: close }, message("action.cancel")),
          own.canCreate &&
            own.current !== undefined &&
            (isChanged || own.isUnsaved)
            ? createElement(
                Button,
                {
                  "data-action": "save",
                  onClick() {
                    const applied = form()
                    if (applied !== undefined) own.save(applied)
                  },
                },
                message("action.save")
              )
            : null,
          createElement(
            Button,
            {
              variant: "primary",
              "data-action": "apply",
              onClick: () => void form(),
            },
            message("report.form")
          )
        )
      )
    ),
    inserting === undefined
      ? null
      : createElement(FieldWindow, {
          title: message(insertTitle(inserting, item)),
          choices,
          refusalOf: ({ field }) => field && refusedField(field),
          onTake: ({ field }) => {
            const next = structureWith(parts, item.key, inserting, field!)!
            setDraft(setStructure(draft, next, true))
            setChosen(next.selected)
            setInserting(undefined)
          },
          onClose: () => setInserting(undefined),
        }),
    question.asking
      ? createElement(QuestionDialog, {
          ...{ about: "discard", text: ["report.unapplied"] },
          ...{ onStay: question.stay, onLeave: question.leave },
        })
      : null
  )
}
