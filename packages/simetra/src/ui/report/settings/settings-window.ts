import {
  createElement,
  Fragment,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react"
import { useWriter } from "simetra/data/react"
import {
  LIMIT_REASONS,
  canonicalReportSettings,
  reportName,
  reportLookOf,
  reportRequestSettings,
  reportSettingsRefusals,
  reportSettingsSchema,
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
import { FiltersTab, MainTab } from "./filter-tabs"
import { RulesTab, type RuleStart } from "./rules-tab"
import { addRule, type LookRule, type SettingsDraft } from "./settings-draft"
import {
  LookTab,
  MeasuresTab,
  OrderTab,
  type SettingsRefusal,
} from "./settings-tabs"
import { StructureTab } from "./structure-tab"
import { useTableNames } from "./tab-parts"

const REASONS: Readonly<Record<string, MessageKey>> = {
  [LIMIT_REASONS.reportBlocksBalance]: "report.blocksBalance",
  [LIMIT_REASONS.reportRecorderUnavailable]: "report.refusedRecorder",
  [LIMIT_REASONS.reportRecorderBalance]: "report.refusedBalance",
  [LIMIT_REASONS.reportColumnsMeasure]: "report.refusedColumnsMeasure",
}

/** Вкладка, на якій стоїть частина налаштувань. */
const TAB_OF: Readonly<Record<string, string>> = {
  ...{ period: "main", parts: "structure", measures: "measures" },
  ...{ filters: "filters", order: "order" },
}
const tabOf = ({ path }: SettingsRefusal): string =>
  TAB_OF[String(path[0])] ?? "main"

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
  { settings: draft }: SettingsDraft
): readonly SettingsRefusal[] {
  const { message } = useTexts()
  const catalog = useCatalogIndex()
  return useMemo(() => {
    // Судимо те, що піде в запит: два імені одного поля — повтор.
    const settings = canonicalReportSettings(entry, draft)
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
      recorderAvailable:
        actionColumns(of).declared.size === columns.declared.size,
      // Мова не впливає на те, чи прийме умову обчислювач.
      sortLanguage: "en",
    }).map(({ path, reason }) => ({
      path,
      text: message(REASONS[reason ?? ""] ?? "report.refused"),
    }))
    return [...issues, ...judged]
  }, [entry, catalog, draft, fixed, message])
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
    settings: choice.settings,
    off: choice.off ?? [],
    look: {
      ...reportLookOf(variant, choice.look),
      screen: screenOf(screen.entry, variant, choice),
    },
  }))
  const [draft, setDraft] = useState(initial)
  const [tab, setTab] = useState(start === undefined ? "main" : "rules")
  const all = useRefusals(screen, draft)
  // Щойно додане ще не помилка: чого йому бракує, сказано на місці, а відмовою це
  // стає, коли людина хоче сформувати.
  const [isAsked, setAsked] = useState(false)
  if (isAsked && all.every(({ isInPlace }) => isInPlace !== true))
    setAsked(false)
  const refusals = isAsked ? all : all.filter((one) => one.isInPlace !== true)
  const names = useTableNames(screen, draft)
  /** Таблиця, до якої веде відмова: її бере вкладка структури. */
  const [sought, setSought] = useState<number>()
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
      "main",
      "report.mainTab",
      createElement(MainTab, {
        ...tabProps,
        onReady: (ready) => void (periodReady.current = ready),
      }),
    ],
    [
      "structure",
      "report.structure",
      createElement(StructureTab, {
        ...{ ...tabProps, sought },
        onSought: () => setSought(undefined),
      }),
    ],
    ["measures", "report.measures", createElement(MeasuresTab, tabProps)],
    ["filters", "report.filter", createElement(FiltersTab, tabProps)],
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
  /** Застосоване вибране; `undefined` — вікно лишається й каже чому. */
  const form = () => {
    const [refused] = all
    if (refused !== undefined) {
      setAsked(true)
      const [of, at] = refused.path
      if (of === "parts" && typeof at === "number") setSought(at)
      return void setTab(tabOf(refused))
    }
    if (!periodReady.current) return void setTab("main")
    if (pending === null) return void setTab("rules")
    onClose()
    return apply(pending === undefined ? draft : addRule(draft, pending))
  }
  /** Перша відмова; коли таблиць кілька — і котрої вона. */
  const refusedText = () => {
    const [refused] = refusals
    if (refused === undefined) return undefined
    const { path, text } = refused
    const table = path[0] === "parts" ? names[Number(path[1])]?.name : undefined
    return table === undefined ? text : `«${table}»: ${text}`
  }
  const label = `${message("report.settingsTitle")}: ${name}`
  return createElement(
    Fragment,
    null,
    createElement(
      Dialog,
      { label, onClose: close },
      createElement(
        "div",
        { className: "simetra-settings", "data-region": "report-settings" },
        createElement("h2", { className: "simetra-settings__name" }, label),
        createElement(Tabs, {
          label: message("report.settingsTitle"),
          value: tab,
          onChange: setTab,
          items: tabs.map(([id, title, content]) => ({
            ...{ id, title: message(title), content, mark: refusalOf(id) },
          })),
        }),
        createElement(
          "footer",
          { className: "simetra-settings__actions" },
          createElement(
            "span",
            { role: "status", className: "simetra-field__error" },
            refusedText()
          ),
          createElement(Button, { onClick: close }, message("action.cancel")),
          // Шлях один: спершу застосувати, тоді зберегти застосоване.
          own.canCreate
            ? createElement(
                Button,
                {
                  "data-action": "save-as",
                  onClick: () => form() && own.ask("create"),
                },
                message("report.saveAsMore")
              )
            : null,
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
    question.asking
      ? createElement(QuestionDialog, {
          ...{ about: "discard", text: ["report.unapplied"] },
          ...{ onStay: question.stay, onLeave: question.leave },
        })
      : null
  )
}
