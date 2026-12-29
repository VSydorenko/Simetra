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
  reportName,
  reportLookOf,
  sameValue,
  type LocalizedString,
} from "simetra/model"
import { draftOwner, type MessageKey } from "simetra/ui/model"
import { QuestionDialog } from "../../card/question-dialog"
import { useExitQuestion } from "../../exit-question"
import { useTextOptions, useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { Dialog } from "../../primitives/dialog"
import { Tabs } from "../../primitives/tabs"
import { screenOf } from "../screen-filters"
import type { ReportScreen } from "../use-report-screen"
import { FiltersTab } from "./filter-tabs"
import { fieldRefusal } from "./field-refusal"
import { FieldWindow } from "./field-window"
import { RulesTab, type RulePending, type RuleStart } from "./rules-tab"
import {
  measuresOf,
  setRules,
  withRuleAt,
  setStructure,
  type LookRule,
  type RulesPlace,
  type SettingsDraft,
} from "./settings-draft"
import { settingsRefusals } from "./settings-refusals"
import {
  LookTab,
  MeasuresTab,
  OrderTab,
  type SettingsRefusal,
} from "./settings-tabs"
import { FIELD_TABS, FieldPane } from "./field-pane"
import { PartPane, SidePane, type PartAside } from "./selected-pane"
import {
  REPORT_KEY,
  structureKeyAt,
  structureOf,
  structureWith,
  withKeys,
  withoutKeys,
  type StructureInsert,
  type StructureItem,
} from "./structure"
import { StructureTree } from "./structure-tree"
import { Note, useReportOf, useTableNames } from "./tab-parts"
import { useFieldChoices, useStructureFaces } from "./use-structure"

const PART_TABS = ["filters", "measures", "order", "format"]
/** Вкладка, на якій стоїть частина налаштувань усього звіту. */
const TAB_OF: Readonly<Record<string, string>> = {
  ...{ measures: "measures", order: "order" },
}
const tabOf = ({ path }: SettingsRefusal): string | undefined =>
  path[0] === "parts" ? undefined : (TAB_OF[String(path[0])] ?? "filters")

/** Чому звіт копії не візьме. */
function useRefusals(
  { entry, fixed }: ReportScreen,
  { settings }: SettingsDraft
): readonly SettingsRefusal[] {
  const { message } = useTexts()
  const of = useReportOf({ entry })
  const options = useTextOptions()
  return useMemo(
    () => settingsRefusals(of, settings, fixed, message, options),
    [of, settings, fixed, message, options]
  )
}

/** Як зветься вибір поля: він каже, куди поле стане. */
function insertTitle(insert: StructureInsert, item: StructureItem): MessageKey {
  if (insert === "above") return "report.addAbove"
  if (insert === "instead") return "report.replaceField"
  if (insert === "beside")
    return "side" in item && item.side === "cols"
      ? "report.addBesideCols"
      : "report.addBesideRows"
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
  /** Where the rule goes: a table or a field with rules of its own. */
  readonly at: RulesPlace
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
  /** Правило, з яким вікно відкрила дія, і пункт дерева, де воно стоятиме. */
  const [asking] = useState(
    () =>
      start && {
        rule: start.rule,
        key: structureKeyAt(initial.settings.parts, start.at),
      }
  )
  const startOf = (key: string) =>
    asking?.key === key ? asking.rule : undefined
  const [tab, setTab] = useState(start === undefined ? "filters" : "rules")
  const all = useRefusals(screen, draft)
  // Щойно додане ще не помилка: чого йому бракує, сказано на місці, а відмовою це
  // стає, коли людина хоче сформувати.
  const [isAsked, setAsked] = useState(false)
  if (isAsked && all.every(({ isInPlace }) => isInPlace !== true))
    setAsked(false)
  const refusals = isAsked ? all : all.filter((one) => one.isInPlace !== true)
  const names = useTableNames(screen, draft)
  const [chosen, setChosen] = useState(asking?.key ?? REPORT_KEY)
  const [partTab, setPartTab] = useState(asking ? "format" : "measures")
  const [fieldTab, setFieldTab] = useState(asking ? "format" : "order")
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
  const of = useReportOf(screen)
  const options = useTextOptions()
  const faceOf = useStructureFaces(screen, choices, names, parts, refusals)
  // Недописана дата копії ще не дійшла: формувати з попередньою не можна.
  const periodReady = useRef(true)
  // Правила, набрані й не додані, за пунктом дерева: «Сформувати» бере й їх; `null` —
  // набране помилкове, і без нього форми не буде: мовчки зникнути воно не може.
  const [typed, setTyped] = useState<ReadonlyMap<string, LookRule | null>>(
    new Map()
  )
  // Місця вже немає — немає й правила для нього.
  const pending = [...typed].filter(([key]) => items.has(key))
  const pendingAt =
    (key: string): RulePending =>
    (rule) =>
      setTyped((now) => {
        const next = new Map(now)
        if (rule === undefined) next.delete(key)
        else next.set(key, rule)
        return next
      })
  // Відвідане лишається в DOM схованим: недописане правило й відбір без значення
  // живуть у своїх полях, доки вікно відкрите.
  const [visited, setVisited] = useState<readonly string[]>([])
  if (
    (item.kind === "part" || item.kind === "field") &&
    !visited.includes(item.key)
  )
    setVisited([...visited, item.key])
  const isChanged =
    // Порядок ключів не важить: поле, замінене туди й назад, — те саме.
    pending.length > 0 || !sameValue(draft, initial)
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
        ...{ screen, start: startOf(REPORT_KEY), note: "report.rulesNote" },
        rules: draft.look.format,
        onRules: (rules) => setDraft(setRules(draft, rules)),
        measures: measuresOf(draft, 0),
        onPending: pendingAt(REPORT_KEY),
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
      const key = structureKeyAt(parts, refused.path)
      const isField = items.get(key)?.kind === "field"
      // Перший після місця крок шляху, що зветься вкладкою, — вона й є.
      const own = refused.path
        .map(String)
        .find((step) =>
          (isField ? FIELD_TABS : PART_TABS).some((one) => one === step)
        )
      if (own !== undefined) (isField ? setFieldTab : setPartTab)(own)
      return void setChosen(key)
    }
    if (!periodReady.current) return void showWhole("filters")
    const misread = pending.find(([, rule]) => rule === null)
    if (misread !== undefined) {
      if (misread[0] === REPORT_KEY) return void showWhole("rules")
      setPartTab("format")
      setFieldTab("format")
      return void setChosen(misread[0])
    }
    onClose()
    const whole = pending.reduce(
      (now, [key, rule]) =>
        withRuleAt(now, structureOf(now.settings.parts).get(key), rule!),
      draft
    )
    return apply({ ...whole, settings: withoutKeys(whole.settings) })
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
  const paneOf = (one: Extract<StructureItem, { kind: "part" | "field" }>) => {
    const { name: title, refusal, fields = [title] } = faceOf(one)
    if (one.kind === "part")
      return createElement(PartPane, {
        ...{ ...tabProps, item: one, choices, name: names[one.at]!.title },
        ...{ tab: partTab, onTab: setPartTab },
        ...{ aside: aside.current, titles: titles.current },
        ...{ start: startOf(one.key), onPending: pendingAt(one.key) },
      })
    return createElement(FieldPane, {
      ...{
        ...tabProps,
        item: one,
        choices,
        name: title,
        titles: fields,
        refusal,
      },
      ...{ tab: fieldTab, onTab: setFieldTab },
      onInsert: setInserting,
      ...{ start: startOf(one.key), onPending: pendingAt(one.key) },
    })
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
            setDraft(setStructure(draft, next))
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
          // Свого тут немає, а кнопка звідси веде у вікно вибору: сховану її фокус
          // уже не знайшов би.
          item.kind === "side"
            ? createElement(SidePane, {
                ...{ key: item.key, item, name: faceOf(item).name },
                refusal: faceOf(item).refusal,
                onInsert: () => setInserting("inside"),
              })
            : null,
          visited.map((key) => {
            const one = items.get(key)
            return one?.kind !== "part" && one?.kind !== "field"
              ? null
              : createElement(
                  "div",
                  { key, hidden: key !== item.key },
                  paneOf(one)
                )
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
          title: message(insertTitle(inserting, item), {
            name: faceOf(item).name,
          }),
          choices,
          refusalOf: ({ field }) =>
            field &&
            fieldRefusal(
              draft.settings,
              item.key,
              inserting,
              field,
              message,
              of,
              options
            ),
          onTake: ({ field }) => {
            const next = structureWith(parts, item.key, inserting, field!)!
            setDraft(
              setStructure(
                draft,
                next,
                // Поле в рядок вибраного не ставить самого рядка: свій порядок за
                // часом дістає лише період чи документ, який щойно з'явився.
                inserting === "beside"
                  ? undefined
                  : (id) => screen.entry.measures.some((one) => one.id === id)
              )
            )
            setChosen(next.selected)
            const now = structureOf(next.parts).get(next.selected)
            // Відбір заміненого поля лишився: його показуємо, а не лише діємо.
            if (
              inserting === "instead" &&
              now?.kind === "field" &&
              (now.field.filters ?? now.field.off) !== undefined
            )
              setFieldTab("filters")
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
