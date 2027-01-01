import {
  createElement,
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactElement,
  type RefObject,
} from "react"
import {
  useRow,
  useWriter,
  type CardSection,
  type UseRowResult,
} from "simetra/data/react"
import {
  PROBLEMS_MAX,
  type CatalogEntry,
  type CatalogEntrySection,
  type CatalogIndex,
  type CommandError,
} from "simetra/model"
import { isUnknownValue } from "simetra/data"
import { PageTitle, useCatalogEntry, useCatalogIndex } from "../catalog"
import {
  includedTarget,
  useRefsRead,
  HostFieldEditor,
  RefView,
  cardFields,
  namedColumns,
  isEditableType,
  isLongText,
  labelBy,
  refInclude,
  requiredFor,
  rowScopeOf,
  useLineTargets,
  type FieldColumn,
  type RowScope,
} from "../fields"
import {
  draftOwner,
  exitAnswer,
  isTabularTooLarge,
  linesInOrder,
  type CardDraftState,
  type FormAction,
  type FormChange,
  type FormController,
  type FormStage,
  type FormSection,
  type FormState,
  type MessageKey,
  type ShownRow,
} from "simetra/ui/model"
import { useBlockedInput } from "../block-input"
import { useExitQuestion } from "../exit-question"
import { useTexts } from "../messages"
import { useNavigation } from "../navigation"
import { Button, type ButtonProps } from "../primitives/button"
import { useRecordTitle } from "../record-title"
import { Field as FieldFrame } from "../primitives/field"
import { HostStatus } from "../primitives/host-status"
import { Notice, stateTone } from "../primitives/notice"
import { Skeleton } from "../primitives/skeleton"
import { RefusalText } from "../refusal"
import {
  toldWithoutPlace,
  usePlaceWords,
  useRefusalPlace,
} from "../refusal-place"
import { isFolder } from "../folder"
import { isFocusElsewhere, useReturnFocus } from "../return-focus"
import { viewMarkers } from "../view-markers"
import {
  failedKey,
  stateMessageKey,
  type DisplayState,
} from "../list/state-cell"
import { BackToList } from "./back-to-list"
import { useCardForm } from "./use-card-form"
import { CardMenu } from "./mark-deletion"
import { QuestionDialog } from "./question-dialog"
import { takeFocus } from "./focus-handover"
import { FormCodeNotice, FormFillNotice, useFormCode } from "./form-code"
import { useOpenTab } from "./open-tab"
import {
  FormBody,
  firstTab,
  MAIN_TAB,
  MOVEMENTS_TAB,
  placesOf,
  useFormLayout,
  type FormPlace,
} from "./form-body"
import { LinesChoiceBar, ServerLinesTable } from "./lines-conflict"
import { LinesTable, type LinesGoal } from "./lines-table"
import { editableColumns, useSectionColumns } from "./section-columns"
import { useRelatedElements, useRelatedTabs } from "./related-list"
import { Movements, useMovementRegisters } from "./movements"
import { RecordHeading, RecordMarks, useObjectTitles } from "./record-heading"
import {
  NoLines,
  SectionBox,
  SectionTable,
  ReadLine,
  useColumnTitles,
  useTotalsFoot,
  type ChoiceProblemPlace,
} from "./section-frame"
import {
  PostingNote,
  canBePosted,
  closedByPosting,
  failedAttempt,
  refusalLead,
  useRecordKeyTaken,
  useShortage,
  usePostingRights,
  type PostingRights,
} from "./posting"
import { CardTablesProvider } from "./card-choice"
import {
  cardReasons,
  nextReason,
  type CardPlaces,
  type CardReason,
  type CardSpot,
  type SectionPlaces,
} from "./refusal-reasons"
import { ValueBox } from "./value-box"

export interface CardHostProps {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** The row key. */
  id: string
  /** The host is the page: it names the browser tab (`PageTitle`) and offers the way to the list. An embedded host does neither. */
  page?: boolean
}

/**
 * The read of a card: every tabular section of the object and the targets of
 * the header references. One function for the host and the route loader (P4-D spec §6), so the views a loader
 * preloads are the views the host subscribes to.
 */
export function cardQuery(
  entry: CatalogEntry,
  catalog: CatalogIndex
): {
  tabularSections: readonly string[]
  include?: readonly string[]
} {
  const include = refInclude(cardFields(entry), catalog)
  return {
    tabularSections: entry.tabularSections.map((s) => s.name),
    ...(include.length === 0 ? {} : { include }),
  }
}

function Text(props: { messageKey: MessageKey }) {
  return useTexts().message(props.messageKey)
}

// Ліниве поле без ключа ще не прочитане: порожній редактор показав би
// значення, якого ніхто не бачив (#1157). Прочитане `null` — значення.
const isUnread = ({ attribute, name }: FieldColumn, draft: FormState) =>
  !isNew(draft) &&
  attribute.load === "lazy" &&
  !Object.hasOwn(draft.values, name)

/** Whether the card is still that of a new record: its row is not read. */
const isNew = (draft: FormState) => draft.stage !== "existing"

// Поле нового запису: право створення, доки запис не пішов; далі — лише те, що
// потім запише й зміна, бо створення вже не повернути.
const hasNewEditor = (
  { attribute }: FieldColumn,
  draft: FormState,
  catalog: CatalogIndex
) =>
  draft.stage !== "final" &&
  draft.state !== "hidden" &&
  // Введене раніше за відповідь сервера вона затерла б.
  !draft.fill.opening &&
  attribute.insert &&
  (attribute.update || (draft.stage === "new" && draft.state !== "saving")) &&
  isEditableType(attribute, catalog)

/** A field of the header as the form of this card declares it. */
interface HeaderColumn extends FieldColumn {
  /** The form shows it without an editor. */
  readonly readOnly: boolean
}

// Поле має редактор лише за правом атрибута й відповіддю ядра на це поле
// (§5.2); поле, яке чернетка вже тримає, лишається редагованим. Тип, якого
// зріз не редагує, — показ.
const hasEditor = (
  column: HeaderColumn,
  card: UseRowResult,
  draft: FormState,
  catalog: CatalogIndex,
  posting: PostingRights | undefined
) =>
  // Перед чернеткою: код форми пише й у таке поле, а редактора воно не дістає.
  !column.readOnly &&
  (isNew(draft)
    ? hasNewEditor(column, draft, catalog)
    : column.attribute.update &&
      !closedByPosting(draft, posting, draft.edited.has(column.name)) &&
      (card.fieldWritable(column.name) === "ok" ||
        draft.edited.has(column.name)) &&
      isEditableType(column.attribute, catalog) &&
      !isUnread(column, draft))

/** What waits for the person at a field of the header. */
interface FieldNeeds {
  readonly refused: CommandError | undefined
  /** The row of the server beside the edit, while they are in conflict. */
  readonly server: ShownRow | undefined
  /** What the transfer has not written. */
  readonly left: FormState["leftOut"][number] | undefined
}

/** The place of the form an element stands at. */
function spotAt(
  element: Element,
  places: readonly FormPlace[]
): CardSpot | undefined {
  const field =
    element.closest<HTMLElement>("[data-field-slot]")?.dataset.fieldSlot
  if (field !== undefined) {
    const at = places.find((p) => p.type === "field" && p.name === field)
    return at && { at }
  }
  const section = element
    .closest(".simetra-card__section")
    ?.querySelector<HTMLElement>("[data-section]")?.dataset.section
  const at = places.find((p) => p.type === "section" && p.name === section)
  return (
    at && {
      at,
      rowId: element.closest<HTMLElement>("[data-line-key]")?.dataset.lineKey,
      column: element.closest<HTMLElement>("[data-field]")?.dataset.field,
    }
  )
}

/** What waits for the person at the table of a section. */
interface SectionNeeds {
  /** The refusal stands over the table or in a cell of it. */
  readonly refused: boolean
  /** The lines are not shown: there are too many of them. */
  readonly unread: TooLarge | undefined
  /** The lines of the person or of the server: the side is not chosen. */
  readonly undecided: boolean
}

/** The form gives the first reason of a place as its refusal too. */
const isReason = (draft: FormState, refusal: FormState["error"]): boolean =>
  refusal !== undefined && draft.reasons.some((r) => r.refusal === refusal)

// Єдиний перелік причин, крім `draft.reasons`: поле й таблиця показують саме
// їх, і з них же складається позначка закритої вкладки. Нову причину додають сюди.
function fieldNeeds(
  column: HeaderColumn,
  { draft, card, posting }: Pick<ItemProps, "draft" | "card" | "posting">,
  catalog: CatalogIndex
): FieldNeeds {
  const { name, readOnly } = column
  const given = draft.fieldErrors[name]
  // Причини поле дістає всі, а не лише першу: їх дає `cardReasons`.
  const refused = isReason(draft, given) ? undefined : given
  return {
    // Без контрола відмову ні з чим зв'язати: її каже наполегливий регіон. Він
    // не знає лише про значення коду форми, якого поле не бере.
    refused:
      hasEditor(column, card, draft, catalog, posting) ||
      (readOnly && refused !== draft.error)
        ? refused
        : undefined,
    // Лише перечитаний: до того сховище показує базу користувача.
    server:
      draft.serverRead && draft.edited.has(name) ? draft.shown : undefined,
    left: draft.leftOut.find(({ field }) => field === name),
  }
}

function sectionNeeds(
  section: CatalogEntrySection,
  props: Pick<ItemProps, "draft" | "card" | "posting">
): SectionNeeds {
  const lines = entryLines(section, props)
  const { error } = props.card
  return {
    refused:
      lines !== undefined &&
      (lines.error !== undefined ||
        Object.values(lines.lineErrors).some(
          (cells) => Object.keys(cells ?? {}).length > 0
        )),
    unread:
      lines === undefined && isTooLarge(error, section) ? error : undefined,
    undecided: props.draft.transferBlockedBy.has(section.name),
  }
}

/** Why a closed tab with this field or table needs the person. */
const tabMark = (needs: FieldNeeds | SectionNeeds): MessageKey | undefined => {
  if (needs.refused !== undefined && needs.refused !== false)
    return "card.tabRefused"
  if ("undecided" in needs)
    return needs.unread !== undefined
      ? "card.tabUnread"
      : needs.undecided
        ? "card.tabUndecided"
        : undefined
  return needs.server !== undefined || needs.left !== undefined
    ? "card.tabUndecided"
    : undefined
}

/** Найважливіша причина вкладки — остання: вона заступає решту. */
const TAB_MARKS = [
  "card.tabUndecided",
  "card.tabUnread",
  "card.tabRefused",
] as const satisfies readonly MessageKey[]

function Field(props: {
  object: string
  /** The key of the record; none — a new one. */
  id: string | undefined
  column: HeaderColumn
  /** The row under the draft; a new record has none until it is read. */
  shown: ShownRow | undefined
  card: UseRowResult
  draft: FormState
  /** Takes the input of the field, or says on the card that it was not taken. */
  onInput(
    field: string,
    value: unknown,
    error?: CommandError,
    done?: boolean
  ): void
  /** The person completed what they typed. */
  onCommit(this: void): void
  rowScope: RowScope | null | undefined
  /** The targets of the card are not read yet: see `useRefsRead`. */
  refsReading: boolean
  posting: PostingRights | undefined
  needs: FieldNeeds
  /** The open reasons of the last refusal about the field. */
  reasons: readonly CardReason[]
}): ReactElement {
  const { object, column, shown, card, draft, onInput, rowScope } = props
  const { onCommit, refsReading } = props
  const { attribute, name } = column
  const { title } = useTexts()
  const unread = isUnread(column, draft)
  const editable = hasEditor(
    column,
    card,
    draft,
    useCatalogIndex(),
    props.posting
  )
  const value = draft.values[name]
  const { refused, server, left } = props.needs
  const errors = [
    ...(refused === undefined ? [] : [{ index: -1, refusal: refused }]),
    ...props.reasons.map(({ reason }) => reason),
  ]
  const long = isLongText(attribute)
  // Ціль читається разом із рядком; щойно вибраний ключ поле читає саме.
  const target = includedTarget(shown?.refs?.[name], refsReading)
  const box = (content: ReactElement) =>
    createElement(ValueBox, { attribute, view: !editable && !unread }, content)
  return createElement(
    "div",
    {
      "data-field-slot": name,
      className: long
        ? "simetra-card__field simetra-card__field--wide"
        : "simetra-card__field",
    },
    createElement(FieldFrame, {
      label: title(`catalog.${object}.${name}`, attribute.title, name),
      labelBy: labelBy(attribute),
      // Дату з `autotime` у новому записі поставить сервер, а в збереженому
      // порожньою вона не лишається.
      required:
        attribute.autotime === true && props.id !== undefined
          ? "save"
          : requiredFor(attribute),
      // Біля поля — його відмова: кодек T0, `command.invalid` з `path` чи обмеження бази.
      error:
        errors.length === 0
          ? undefined
          : errors.map(({ index, refusal }) =>
              createElement(
                "div",
                { key: index, "data-field-error": refusal.code },
                createElement(RefusalText, { error: refusal })
              )
            ),
      children: unread
        ? box(createElement(Skeleton, { lines: long ? 3 : 1 }))
        : editable
          ? (control) =>
              box(
                createElement(HostFieldEditor, {
                  ...control,
                  attribute,
                  value,
                  rowScope,
                  record: { key: props.id, values: draft.values },
                  target,
                  onChange: (next, codec, done) =>
                    onInput(name, next, codec, done),
                  onCommit,
                })
              )
          : box(
              createElement(RefView, {
                attribute,
                value,
                unknown: isUnknownValue(draft.values, name),
                rowScope,
                target,
              })
            ),
    }),
    shown?.staleFields.includes(name) === true
      ? createElement(
          "span",
          { "data-hint": "stale", className: "simetra-card__hint" },
          createElement(Text, { messageKey: "state.stale" })
        )
      : null,
    server !== undefined
      ? createElement(
          "div",
          { className: "simetra-card__server" },
          createElement(
            "span",
            { className: "simetra-card__server-label" },
            createElement(Text, { messageKey: "state.onServer" })
          ),
          " ",
          // Ліниве поле приходить пізніше за шапку: до того сховище тримає
          // старе значення або нічого, а підпис обіцяє поточне.
          server.staleFields.includes(name) ||
            !Object.hasOwn(server.values, name)
            ? createElement(Skeleton, { lines: 1 })
            : createElement(
                "span",
                { "data-server": name },
                createElement(RefView, {
                  attribute,
                  value: server.values[name],
                  unknown: isUnknownValue(server.values, name),
                  rowScope,
                  // Рядок цілі з іншим ключем поле відкидає саме.
                  target,
                })
              )
        )
      : null,
    // До дії: чого «Перенести мої зміни» не візьме.
    draft.notTransferable.has(name)
      ? createElement(
          "span",
          {
            "data-hint": "not-transferable",
            className: "simetra-card__server",
          },
          createElement(Text, { messageKey: "state.notTransferable" })
        )
      : null,
    // Після неї: що саме не записано, доки людина не скаже, що бачила.
    left === undefined
      ? null
      : createElement(
          "div",
          { "data-left-out": name, className: "simetra-card__server" },
          ...(
            [
              ["state.notWritten", left.value],
              ["state.onServer", left.server],
            ] as const
          ).flatMap(([messageKey, was]) => [
            createElement(
              "span",
              { key: messageKey, className: "simetra-card__server-label" },
              createElement(Text, { messageKey })
            ),
            " ",
            createElement(
              "span",
              { key: `${messageKey}-value`, "data-left-value": messageKey },
              createElement(RefView, {
                attribute,
                value: was,
                rowScope,
                target,
              })
            ),
            " ",
          ])
        )
  )
}

type TooLarge = NonNullable<UseRowResult["error"]> & { reason?: string }

/**
 * Whether the read error is about this section: over `TABULAR_LINES_MAX` the
 * server does not cut the lines but refuses (P4-D spec §5.2).
 */
function isTooLarge(
  error: UseRowResult["error"],
  section: CatalogEntrySection
): error is TooLarge {
  return (
    error !== undefined &&
    "reason" in error &&
    isTabularTooLarge(error) &&
    (error.path === undefined ||
      (error.pathKind === "attribute" && error.path === section.name))
  )
}

/** Прочитані рядки ніхто не вводив, тож відмов клітинок у них немає. */
const NO_LINE_ERRORS: FormSection["lineErrors"] = {}
/** Доки вибір колонок читається. */
const NO_COLUMNS: readonly FieldColumn[] = []

function Section(props: {
  object: string
  section: CatalogEntrySection
  data: CardSection | undefined
  /** Why the lines are not shown. */
  unread: TooLarge | undefined
  /** The columns the form names; without them — every one. */
  columns: readonly string[] | undefined
  /** The tab says the title of the section. */
  alone: boolean
  /** Where the card tells that the choice of columns does not act. */
  problemAt: ChoiceProblemPlace
  rowScope: RowScope | null | undefined
}): ReactElement {
  const { object, section, data, unread, rowScope, alone } = props
  const headingId = useId()
  const choice = useSectionColumns(object, section, props.columns)
  const columns = choice.shown ?? NO_COLUMNS
  // Сталий перелік: суми під рядками рахує лише нове читання.
  const read = data?.lines
  const lines = useMemo(() => linesInOrder(section, read), [section, read])
  const titles = useColumnTitles(object, section, choice.offered)
  const foot = useTotalsFoot(lines, NO_LINE_ERRORS, columns, titles)
  const targetOf = useLineTargets(columns, lines)
  // Таблиця показує причину, а не неповні рядки.
  if (unread !== undefined) {
    return createElement(
      SectionBox,
      { object, section, headingId, alone },
      createElement(
        "div",
        { "data-section": section.name, "data-section-state": unread.reason },
        createElement(
          Notice,
          { tone: "warning", code: unread.code },
          createElement(RefusalText, { error: unread })
        )
      )
    )
  }
  return createElement(
    SectionBox,
    {
      ...{ object, section, headingId, alone, choice },
      problemAt: props.problemAt,
    },
    createElement(
      SectionTable,
      {
        ...{ object, section, headingId, choice },
        // Доки рядки читаються, «немає» було б неправдою.
        foot:
          data?.complete === true && lines.length === 0
            ? [createElement(NoLines, { key: "empty" })]
            : foot,
      },
      ...lines.map((line) =>
        createElement(ReadLine, {
          key: line.key,
          ...{ columns, line, rowScope },
          target: targetOf,
        })
      )
    )
  )
}

/** The lines of the section as the form holds them; `undefined` — it has none. */
const sectionOf = (draft: FormState, { name }: CatalogEntrySection) =>
  Object.hasOwn(draft.sections, name) ? draft.sections[name] : undefined

/**
 * The section as the table of entered lines shows it; `undefined` — the card
 * shows the lines of its reader without editors. What the user has entered
 * always stays in the table.
 */
function entryLines(
  section: CatalogEntrySection,
  props: Pick<ItemProps, "draft" | "card" | "posting">
): FormSection | undefined {
  const { draft, card, posting } = props
  const held = sectionOf(draft, section)
  // Причини таблиця дістає всі, а не лише першу: їх дає `cardReasons`.
  const lines =
    held !== undefined && isReason(draft, held.error)
      ? { ...held, error: undefined }
      : held
  if (lines === undefined || isNew(draft) || lines.edited) return lines
  return section.attributes.some(({ update }) => update) &&
    card.writable === "ok" &&
    !closedByPosting(draft, posting, false) &&
    // Читання ще нічого не дало чи відмовило: це каже показ, а не порожня таблиця.
    (lines.blocked !== "unread" ||
      (lines.lines.length > 0 && !isTooLarge(card.error, section)))
    ? lines
    : undefined
}

/** What the buttons do in this frame; `undefined` — the form does not offer it. */
type CardActs = Pick<
  FormState,
  | "cancel"
  | "transfer"
  | "dismiss"
  | "retry"
  | "reread"
  | "acknowledge"
  | "post"
  | "unpost"
> & {
  readonly save: () => void
  /** «Mark for deletion» or the removal of the mark: the one the row allows. */
  readonly mark: () => void
}

interface ItemProps {
  object: string
  entry: CatalogEntry
  rowScope: RowScope | null | undefined
  card: UseRowResult
  draft: FormState
  acts: CardActs
  /** Only for an object with posting. */
  posting: PostingRights | undefined
}

/** «Post» stands on the card: it is then the main button instead of «Save». */
const offersPost = ({ draft, posting }: ItemProps) =>
  posting !== undefined &&
  posting.post !== "denied" &&
  (draft.posted === false || draft.stage === "new")

const item = (messageKey: MessageKey, props: ButtonProps) =>
  createElement(Button, props, createElement(Text, { messageKey }))

/**
 * What the user has to do before the transfer: the sections whose lines wait
 * for the choice of a side.
 */
function TransferBlocked(props: {
  object: string
  sections: FormState["transferBlockedBy"]
}): ReactElement {
  const { object, sections } = props
  const { message, title } = useTexts()
  const entry = useCatalogEntry(object)
  const names = entry.tabularSections
    .filter(({ name }) => sections.has(name))
    .map((s) => title(`catalog.${object}.${s.name}`, s.title, s.name))
  return createElement(
    Notice,
    { tone: "warning" },
    createElement(
      "span",
      { "data-hint": "transfer-blocked" },
      entry.tabularSections.length === 1
        ? `${message("lines.transferBlocked")}.`
        : `${message("lines.transferBlocked")}: ${names.join(", ")}`
    )
  )
}

// Дії картки. Умови поза станом чернетки (`isStale`, `canX`) — тут; який стан
// що показує, каже `CARD_STATES`.
const ITEMS = {
  // Несумісний клієнт (`docs/architecture/client-data.md` «Звірка сумісності й
  // контракт сесії») не пише: вимогу оновити застосунок каже стан хоста.
  save: (props: ItemProps) => {
    const { card, draft, acts } = props
    const { action = "save" } = draft
    return card.isStale
      ? null
      : item("action.save", {
          ...(offersPost(props) ? {} : { variant: "primary" as const }),
          busy:
            (draft.state === "saving" && action === "save") ||
            draft.fill.waits === "save",
          onClick: acts.save,
          disabled: !draft.canSave,
        })
  },
  // З правками — збереження й проведення разом: проводиться те, що видно.
  post: (props: ItemProps) => {
    const { card, draft, acts, posting } = props
    return card.isStale || !offersPost(props)
      ? null
      : item(
          isNew(draft) ||
            draft.edited.size > 0 ||
            Object.values(draft.sections).some(({ edited }) => edited)
            ? "action.saveAndPost"
            : "action.post",
          {
            variant: "primary",
            busy:
              (draft.state === "saving" && draft.action === "post") ||
              draft.fill.waits === "post",
            onClick: acts.post,
            disabled:
              acts.post === undefined || posting?.post === "awaiting-snapshot",
          }
        )
  },
  unpost: ({ card, draft, acts, posting }: ItemProps) =>
    card.isStale ||
    posting === undefined ||
    posting.unpost === "denied" ||
    draft.posted !== true
      ? null
      : item("action.unpost", {
          busy: draft.state === "saving" && draft.action === "unpost",
          onClick: acts.unpost,
          disabled:
            acts.unpost === undefined || posting.unpost === "awaiting-snapshot",
        }),
  // «Повторити» — лише `retry` ядра, без умови редагованості (ЗП-1).
  // Чернетка дає її лише без правок: правки шле «Зберегти» (ЗП-2).
  retry: ({ acts }: ItemProps) =>
    acts.retry ? item("action.retry", { onClick: acts.retry }) : null,
  cancel: ({ acts }: ItemProps) =>
    acts.cancel
      ? item("action.cancel", { variant: "ghost", onClick: acts.cancel })
      : null,
  // «Відкинути всі мої зміни» — те саме скидання чернетки й мутації, що й
  // «Скасувати»: поля повертаються до серверного рядка. Перечитування не
  // чекає: доти поля на мить показують стару базу.
  takeServer: ({ acts }: ItemProps) =>
    item("action.takeServer", { onClick: acts.cancel }),
  // Нічого не пише: правки переходять на показаний серверний рядок (ЗП-3).
  transfer: ({ acts }: ItemProps) =>
    item("action.transfer", {
      onClick: acts.transfer,
      disabled: acts.transfer === undefined,
    }),
  dismiss: ({ acts }: ItemProps) =>
    acts.dismiss ? item("action.dismiss", { onClick: acts.dismiss }) : null,
  reread: ({ acts }: ItemProps) =>
    acts.reread
      ? item("action.reread", { variant: "primary", onClick: acts.reread })
      : null,
  acknowledge: ({ acts }: ItemProps) =>
    item("action.acknowledge", { onClick: acts.acknowledge }),
}

interface CardStateEntry {
  /**
   * The row state whose text names the card, also when the row does not show
   * the mutation (`refused`, `dropped`); without it the row state names the
   * card.
   */
  readonly label?: DisplayState
  /** The status text while the server row of the state is still being read. */
  readonly unreadKey?: MessageKey
  /** The actions of the state, in DOM order. */
  readonly items: readonly (keyof typeof ITEMS)[]
  /** The state offers the rare actions too, in the menu «…». */
  readonly menu?: true
}

/** What a card shows in each draft state: a new state needs its row here. */
export const CARD_STATES = {
  idle: { items: ["post", "save", "unpost", "cancel"], menu: true },
  // `label` називає картку й тоді, коли рядок показує іншу мутацію: відмова
  // запису поза карткою старша за власну спробу чернетки.
  saving: { label: "pending", items: ["post", "save", "unpost"], menu: true },
  failed: {
    label: "failed",
    items: ["post", "save", "unpost", "retry", "cancel"],
    menu: true,
  },
  conflict: {
    unreadKey: "state.refreshing",
    items: ["save", "takeServer", "transfer"],
  },
  unknown: { label: "unknown", items: ["save", "dismiss"] },
  purged: { items: [] },
  hidden: { items: ["save", "cancel"] },
} satisfies Record<CardDraftState, CardStateEntry>

/** What the card of a new record offers in each stage before its row is read. */
export const NEW_CARD_STAGES = {
  new: ["post", "save", "cancel"],
  checking: ["reread"],
  final: ["dismiss"],
} satisfies Record<
  Exclude<FormStage, "existing">,
  readonly (keyof typeof ITEMS)[]
>

function itemsOf({
  card,
  draft,
  acts,
}: ItemProps): readonly (keyof typeof ITEMS)[] {
  if (draft.stage !== "existing") return NEW_CARD_STAGES[draft.stage]
  if (card.row === undefined) return []
  // `removed` — стан рядка, а не чернетки: її `purged` ділить із винятком
  // безпеки, чию дію дає смуга стану. Лишається тільки піти до списку.
  if (isGone(card)) return []
  const { items }: CardStateEntry = CARD_STATES[draft.state]
  return acts.acknowledge === undefined ? items : [...items, "acknowledge"]
}

/**
 * The record is not there: deleted or not readable, which the server does not
 * tell apart, and the card does not either.
 */
// Перечитування (`refreshing`) відповіді не скасовує: перше читання — `loading`.
const isGone = ({ row, status, isStale }: UseRowResult): boolean =>
  row === undefined
    ? (status === "ready" || status === "refreshing") && !isStale
    : row.state === "removed"

/** Whether the menu «…» stands on the card: the same states as the buttons. */
const offersMenu = ({
  entry,
  card,
  draft,
}: Pick<ItemProps, "entry" | "card" | "draft">): boolean =>
  draft.stage === "existing" &&
  card.row !== undefined &&
  card.row.state !== "removed" &&
  !card.isStale &&
  (entry.operationFacts?.markDeletion !== undefined ||
    entry.basisOf !== undefined) &&
  (CARD_STATES[draft.state] as CardStateEntry).menu === true

function Actions(
  props: ItemProps & { actionsRef: RefObject<HTMLDivElement | null> }
) {
  const { object, entry, rowScope, card, draft, acts, posting, actionsRef } =
    props
  const items = itemsOf(props)
  if (items.length === 0) return null
  return createElement(
    "div",
    {
      ref: actionsRef,
      "data-region": "card-actions",
      className: "simetra-card__actions",
    },
    draft.transferBlockedBy.size === 0
      ? null
      : createElement(TransferBlocked, {
          object,
          sections: draft.transferBlockedBy,
        }),
    items.map((name) =>
      createElement(ITEMS[name], {
        key: name,
        object,
        entry,
        rowScope,
        card,
        draft,
        acts,
        posting,
      })
    )
  )
}

/** The person waits for the values of the server: the form is closed, a save is kept, or a retry works. */
const isFilling = ({ fill }: FormState): boolean =>
  fill.status === "asking" &&
  (fill.opening || fill.waits !== undefined || fill.retrying)

/** A kept save was dropped; after a failure the notice of the fill says it. */
const notSavedKey = ({ state, fill }: FormState): MessageKey | undefined =>
  state === "idle" && fill.dropped && fill.status !== "failed"
    ? "state.notSaved"
    : undefined

/** What the status of a new record says before its row is read. */
function newRecordKey(draft: FormState): MessageKey | undefined {
  if (draft.state === "purged") return undefined
  if (draft.state === "hidden") return "state.hidden"
  if (draft.state === "saving")
    return ACTION_TEXTS[draft.action ?? "save"] ?? "state.pending"
  if (isFilling(draft)) return "state.filling"
  if (draft.stage === "new")
    return draft.state === "failed" ? "state.failed" : notSavedKey(draft)
  if (draft.stage === "final") {
    if (draft.created) return "state.createdUnseen"
    // Доки відмову не знято, те саме каже вона сама.
    return draft.error === undefined ? "outcome.fateUnknown" : undefined
  }
  if (!draft.created) return "state.unknown"
  return draft.reread === undefined ? "state.created" : "state.createdUnread"
}

/** The text of an own attempt in flight, when it is not a save. */
const ACTION_TEXTS = {
  save: null,
  post: "posting.posting",
  unpost: "posting.unposting",
  mark: "state.marking",
  unmark: "state.unmarking",
} satisfies Record<FormAction, MessageKey | null>

/**
 * The read state of the card and the state of its draft: one component with
 * the list, so the card passes only its own text, refresh and refusal.
 */
function Status(
  props: Pick<ItemProps, "object" | "card" | "draft" | "posting"> & {
    entry: CatalogEntry
    rowScope: RowScope | null | undefined
    /** The refusal of the write that no field shows. */
    refusal: FormState["error"]
    /** The title of the field it is about, when the card shows the field. */
    refusalField: string | undefined
    /** The sections the form has a table for. */
    sections: readonly CatalogEntrySection[]
    /** The titles of the sections that show the refusal above their table. */
    refusedSections: readonly string[]
    /** The last input was not taken. */
    inputLost: boolean
    /** The open reasons of the refusal, in the order of the form. */
    reasons: readonly CardReason[]
    /** Goes to the next place with a reason; none — no reason has a place. */
    onNext: (() => void) | undefined
  }
): ReactElement {
  const { card, draft, entry, refusalField, inputLost } = props
  const { refusedSections, reasons } = props
  const { message } = useTexts()
  const wordsOf = useReasonPlace(entry)
  // Єдина причина без місця на екрані лічильника не потребує: смуга каже її саму.
  const [only] = reasons
  const alone =
    draft.reasonsTotal === 1 && only?.spot === undefined ? only : undefined
  const refusal = alone?.reason.refusal ?? props.refusal
  const counted = reasons.length > 0 && alone === undefined
  const { row } = card
  const { shown } = draft
  const state: CardStateEntry = CARD_STATES[draft.state]
  // Серверний рядок конфлікту ще читається: картка каже читання, не стару базу.
  const unreadKey = draft.serverRead ? undefined : state.unreadKey
  const key = isNew(draft)
    ? newRecordKey(draft)
    : isGone(card)
      ? "card.unavailable"
      : row === undefined
        ? undefined
        : (unreadKey ??
          (isFilling(draft) ? "state.filling" : null) ??
          (draft.state === "saving"
            ? ACTION_TEXTS[draft.action ?? "save"]
            : null) ??
          notSavedKey(draft) ??
          stateMessageKey(state.label ?? row.state))
  const named = useRefusalPlace(entry, refusal)
  // Номер рядка у шляху — посланий: після правки рядків він чужий.
  const place = alone === undefined ? named : wordsOf(alone)
  const shortage = useShortage(refusal, props.rowScope)
  const taken = useRecordKeyTaken(refusal)
  const reason = shortage ?? taken
  // Нову відмову диктор каже одразу, а число після виправлення — згодом: воно не
  // перебиває того, хто пише.
  const left = reasons.length
  const [came, setCame] = useState<{ refusal: typeof refusal; left: number }>()
  if (counted && came?.refusal !== refusal) setCame({ refusal, left })
  const corrected = came?.refusal === refusal && came?.left !== left
  const failed = failedAttempt(draft, row)
  const lead = refusalLead(refusal, failed)
  const undone = failed === undefined ? "state.failed" : failedKey(failed)
  // Поруч зі станом документа «Не проведено» вистачає; причина, чому не
  // збережено, точніша за саме «Не збережено» й стоїть замість нього.
  const headline =
    undone === "state.failedPost"
      ? `${message("posting.notPosted")}.`
      : undone === "state.failed" && lead !== undefined
        ? message(lead)
        : `${message(undone)}.`
  const count = counted
    ? createElement(
        "span",
        { "data-reasons": left },
        `${headline} ${message(
          draft.reasonsCut ? "card.reasonsCut" : "card.reasons",
          { count: String(left), max: String(PROBLEMS_MAX) }
        )}`
      )
    : null
  // Причину каже смуга відмови: назва стану поруч повторила б її.
  const told =
    refusal !== undefined &&
    (key === "state.conflict" ||
      key === "state.failed" ||
      key === "state.unknown")
  // Смуга — для того, що чекає рішення людини чи замінило собою поля. Плинний
  // стан (збереження, застарілість, перечитування конфлікту) стоїть рядком
  // поруч із діями: смуга на мить зсунула б форму. Про конфлікт власного запису
  // каже смуга його відмови.
  const tone =
    draft.storeAhead ||
    row?.state === "hidden" ||
    (!isNew(draft) && isGone(card))
      ? "warning"
      : key === "state.conflict" && refusal === undefined
        ? stateTone("conflict")
        : undefined
  // Про завелику ТЧ каже сама таблиця, а про перечитування — текст: схований
  // рядок і непрочитаний конфлікт уже кажуть, що дані перевіряються.
  const view = isNew(draft)
    ? // Читання картки тут — справа форми: про нього каже її стадія.
      ({
        ...card,
        status: draft.state === "purged" ? "purged" : "ready",
        error: undefined,
      } as const)
    : ({
        ...card,
        // Таблиця введених рядків помилки читання не показує, а тої, якої форма
        // не має, — і поготів.
        error: props.sections.some(
          (s) => entryLines(s, props) === undefined && isTooLarge(card.error, s)
        )
          ? undefined
          : card.error,
        status:
          card.status === "refreshing" &&
          (row?.state === "hidden" || unreadKey !== undefined || isGone(card))
            ? "ready"
            : card.status,
      } as const)
  const hint = (name: string, messageKey: MessageKey) =>
    createElement(
      "span",
      { "data-hint": name },
      createElement(Text, { messageKey })
    )
  const said =
    refusal !== undefined && refusalField === undefined && place === undefined
      ? toldWithoutPlace(refusal)
      : refusal
  return createElement(HostStatus, {
    view,
    refusal: said,
    refusalObject: entry,
    refusalField: counted ? undefined : (refusalField ?? place),
    refusalLead: counted ? undefined : lead,
    refusalDetail: counted ? (corrected ? null : count) : reason?.detail,
    refusalDetailAlone: counted || reason?.alone,
    refusalBelow: createElement(
      Fragment,
      null,
      createElement(
        "div",
        { "aria-live": "polite", "data-status": "reasons" },
        corrected ? count : null
      ),
      counted
        ? createElement(ReasonList, {
            entry,
            reasons: reasons.filter(({ spot }) => spot === undefined),
          })
        : null
    ),
    refusalActions:
      counted && props.onNext !== undefined
        ? createElement(
            Button,
            {
              onClick: props.onNext,
              "aria-label": message("card.nextReasonName"),
              "data-action": "next-reason",
            },
            message("card.nextReason")
          )
        : undefined,
    refusalCode: !counted,
    tone,
    // Перечитування конфлікту, що впало, від того, що йде, ядро не відрізняє.
    dataRefresh:
      unreadKey !== undefined
        ? { label: "action.refreshCard", onClick: card.refresh }
        : undefined,
    note: createElement(
      Fragment,
      null,
      key === undefined || told
        ? null
        : createElement(
            "span",
            null,
            createElement(Text, {
              messageKey: key === "state.failed" ? undone : key,
            })
          ),
      props.posting === undefined
        ? null
        : createElement(PostingNote, { draft, rights: props.posting }),
      // Стан мутації старший за `stale` у назві, але факт застарілості рядка
      // показується підказкою поруч (`docs/architecture/page-hosts.md` «Стан →
      // показ → дії»).
      shown?.stale === true && key !== undefined && key !== "state.stale"
        ? hint("stale", "state.stale")
        : null,
      // Рядок новіший за базу правки: база не рухається, тож збереження дасть
      // `conflict`.
      draft.storeAhead ? hint("store-ahead", "state.storeAhead") : null,
      inputLost ? hint("input-lost", "state.inputLost") : null,
      refusedSections.length === 0
        ? null
        : createElement(
            "span",
            { "data-hint": "refused-lines" },
            createElement(Text, { messageKey: "lines.refused" }),
            ` ${refusedSections.join(", ")}`
          )
    ),
  })
}

/** The place of a reason in words, with the number the line has on the screen. */
function useReasonPlace(
  entry: CatalogEntry
): (reason: CardReason) => string | undefined {
  const wordsOf = usePlaceWords()
  return ({ reason: { place }, line }) => {
    if (place === undefined) return undefined
    if (place.section === undefined) return wordsOf(entry, place)
    const { section, field } = place
    return wordsOf(entry, {
      section,
      ...(line === undefined ? {} : { line }),
      ...(field === undefined ? {} : { field }),
    })
  }
}

/** The reasons no place of the card shows, each with the name of its own. */
function ReasonList(props: {
  entry: CatalogEntry
  reasons: readonly CardReason[]
}): ReactElement | null {
  const { entry, reasons } = props
  const { message } = useTexts()
  const wordsOf = useReasonPlace(entry)
  const items = reasons.map((one) => {
    const { index, refusal } = one.reason
    const place = wordsOf(one)
    return createElement(
      reasons.length === 1 ? "div" : "li",
      { key: index, "data-refusal-reason": "" },
      place === undefined ? null : `${place}: `,
      createElement(RefusalText, {
        error: place === undefined ? toldWithoutPlace(refusal) : refusal,
        object: entry,
      })
    )
  })
  if (items.length < 2) return createElement(Fragment, null, items)
  return createElement(
    "div",
    {
      className: "simetra-card__reasons",
      role: "region",
      "aria-label": message("card.reasonsElsewhere"),
      // Перелік гортається у своїй межі: клавіатура мусить до нього дійти.
      tabIndex: 0,
      "data-long": items.length > 3 ? "" : undefined,
    },
    createElement("ul", null, items)
  )
}

/**
 * Puts the focus on the first refused place after a refused save (visual
 * language spec §5.10). Returns what the user's write calls first.
 */
function useRefusalFocus(
  draft: FormState,
  root: RefObject<HTMLElement | null>,
  actions: RefObject<HTMLElement | null>,
  /** Goes to the first refused place; none — the card shows no such place. */
  toFirst: (() => void) | undefined
): () => void {
  // Лише запис, який почала людина в цій картці: відмова з журналу чи запису
  // поза карткою фокуса не рухає.
  const asked = useRef(false)
  useLayoutEffect(() => {
    if (!asked.current || draft.state === "saving") return
    asked.current = false
    // Хто вже пише деінде, місця не втрачає.
    if (isFocusElsewhere(root.current, actions.current)) return
    toFirst?.()
  })
  return () => {
    asked.current = true
  }
}

/**
 * While the pointer is down a new refusal takes no place, nor does the notice of
 * the form code: the field left by the press says it at once, and the button
 * under the pointer would move away before the click.
 */
function useHeldLayout(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const press = ({ target }: Event) => {
      const card = root.current
      if (card === null || !(target instanceof Node) || !card.contains(target))
        return
      // Ті, що вже стоять, місце тримають: без них форма зсунулась би вгору.
      for (const shown of card.querySelectorAll<HTMLElement>(
        ".simetra-field__error, .simetra-card__form-code"
      ))
        shown.dataset.settled = ""
      card.dataset.pressing = ""
    }
    // Натиск (`click`) приходить після `pointerup`, у тому самому ході.
    const release = () =>
      setTimeout(() => delete root.current?.dataset.pressing, 0)
    // Перехоплення на вікні: перелік посилання закривається й дає відмову ще у
    // своєму обробнику на документі.
    window.addEventListener("pointerdown", press, true)
    window.addEventListener("pointerup", release, true)
    window.addEventListener("pointercancel", release, true)
    return () => {
      window.removeEventListener("pointerdown", press, true)
      window.removeEventListener("pointerup", release, true)
      window.removeEventListener("pointercancel", release, true)
    }
  }, [root])
}

/** The actions of the frame: each answers the input the form did not take. */
function cardActs(
  draft: FormState,
  form: FormController,
  asked: () => void,
  answered: () => void,
  /** Asks before the entered values go; without any it drops at once. */
  discard: () => void
): CardActs {
  const act = (run: (() => boolean) | undefined, before?: () => void) =>
    run === undefined
      ? undefined
      : () => {
          before?.()
          answered()
          return run()
        }
  return {
    save: () => {
      asked()
      answered()
      form.save()
    },
    retry: act(draft.retry, asked),
    cancel: act(
      draft.cancel === undefined
        ? undefined
        : () => {
            discard()
            return true
          }
    ),
    transfer: act(draft.transfer),
    dismiss: act(draft.dismiss),
    reread: act(draft.reread),
    acknowledge: act(draft.acknowledge),
    post: act(draft.post, asked),
    unpost: act(draft.unpost),
    mark: act(draft.marked === true ? draft.unmark : draft.mark) ?? (() => {}),
  }
}

/**
 * The standard card of an object (P4-D spec §5.2): the title of the object with
 * the name of the record and its states, then the declared form of the object —
 * its fields, groups, tabular sections and tabs — over the card draft; without
 * a declared form, every field and section in catalog order. The fields stand
 * in two columns in a wide container. Leaving it with unsaved work asks the user. A `hidden` card shows no value
 * of the row or the draft; a purged or `removed` one drops the draft. Another
 * runtime, object or key is another card with a clean draft. Needs
 * `CatalogProvider`, `NavigationProvider`, `DataRuntimeProvider` and the
 * stylesheet `simetra/ui/styles.css`, the only owner of the sizes.
 */
export function CardHost(props: CardHostProps): ReactElement {
  const { object, id, page } = props
  // Чернетка належить одному власнику (рантайм, об'єкт, ключ): інший власник
  // — новий екземпляр із чистою формою й поколінням, а не скидання в рендері.
  // Тож і незакомічений рендер іншого ключа не чіпає поточної чернетки.
  const owner = draftOwner(useWriter(), object, id)
  return createElement(CardBody, { key: owner, object, id, page })
}

function CardBody(props: CardHostProps): ReactElement {
  const { object, id, page } = props
  const entry = useCatalogEntry(object)
  const catalog = useCatalogIndex()
  const query = useMemo(() => cardQuery(entry, catalog), [entry, catalog])
  const card = useRow({ object, id, ...query })
  const { state: draft, form } = useCardForm({ object, id, ...query }, entry)
  return createElement(RecordScreen, { object, id, page, card, draft, form })
}

type ScreenProps = Omit<Parameters<typeof CardScreen>[0], "posting">

/**
 * {@link CardScreen} with the rights of the posting, when the object has it, and
 * with the choice of the person for its section tables.
 */
export function RecordScreen(props: ScreenProps): ReactElement {
  const entry = useCatalogEntry(props.object)
  return createElement(CardTablesProvider, {
    entry,
    // Права питає лише документ, що проводиться: решті карток знімок не потрібен.
    children: createElement(
      canBePosted(entry) ? DocumentScreen : CardScreen,
      props
    ),
  })
}

function DocumentScreen(props: ScreenProps): ReactElement {
  const { object, id, draft } = props
  const entry = useCatalogEntry(object)
  const posting = usePostingRights(
    entry,
    rowScopeOf(entry, id ?? "", draft.values)
  )
  // Ключ нового кореня скоупу дає сервер, а пакет «створити й провести» мусить
  // його нести: корінь проводиться лише збереженим.
  return createElement(
    CardScreen,
    isNew(draft) && entry.rootCreate === true ? props : { ...props, posting }
  )
}

/**
 * The card over a form: of an existing row and of a new record alike. A new
 * record has no `id` and no row until the form says so (`draft.stage`).
 */
export function CardScreen(props: {
  object: string
  id: string | undefined
  card: UseRowResult
  draft: FormState
  form: FormController
  /** What stands under the heading: the scope and the source of a new record. */
  scope?: ReactElement
  /** Of a new record with a source: the way on when that is unavailable. */
  onWithoutSource?: (() => void) | undefined
  /** The card is the page: it names the browser tab and offers the way to the list. */
  page?: boolean | undefined
  /** Gets the element of the card. */
  place?: RefObject<HTMLDivElement | null>
  /** The rights of the posting, for an object with it. */
  posting?: PostingRights
}): ReactElement {
  const { object, id, card, draft, form, posting } = props
  const entry = useCatalogEntry(object)
  const catalog = useCatalogIndex()
  const creating = isNew(draft)
  const fields = useMemo(
    () =>
      // Чого створення не пише, на новому записі не показуємо: значення в
      // такого поля ще немає.
      cardFields(entry).filter(
        ({ attribute }) => !creating || attribute.insert
      ),
    [entry, creating]
  )
  // Кореня скоупу без ключа ще немає, тож і його скоуп невідомий.
  const rowScope = rowScopeOf(entry, id ?? "", draft.values)
  const ownRoot = useRef<HTMLDivElement | null>(null)
  const root = props.place ?? ownRoot
  const { open, setOpen, show, choose } = useOpenTab(object, id, root)
  const relatedShown = useRelatedElements(entry, rowScope, creating, open)
  const folder = isFolder(entry, draft.values)
  const layout = useFormLayout(entry, fields, relatedShown.has, folder)
  const places = useMemo(() => placesOf(layout), [layout])
  const registers = useMovementRegisters(object)
  // «Основного» новий запис може ще не мати: тоді відкрито першу вкладку, і вона
  // лишається відкритою, коли після збереження воно з'явиться.
  const first = firstTab(layout)
  if (open === MAIN_TAB && first !== undefined && first !== MAIN_TAB)
    setOpen(first)
  // Зникла вкладка забута: повернувшись разом із правом, вона забрала б екран у
  // людини, яка вже працює на іншій.
  else if (
    open !== MAIN_TAB &&
    open !== MOVEMENTS_TAB &&
    !layout.tabs.some(({ id }) => id === open)
  )
    setOpen(first ?? MAIN_TAB)
  const question = useExitQuestion({
    atRisk: form.atRisk,
    closed: () => card.now().purged,
  })
  // Скинуте не повернути, як і лишене на виході: питає та сама таблиця сторожа.
  const [discarding, setDiscarding] = useState(false)
  // Скидати стало нічого (запис дійшов): питання не чекає наступної правки.
  if (discarding && draft.cancel === undefined) setDiscarding(false)
  const discard = () => {
    if (exitAnswer(form.atRisk(), "inApp") === "leave")
      form.getState().cancel?.()
    else setDiscarding(true)
  }
  const { message, title } = useTexts()
  const headingId = useId()
  const row = card.row
  const gone = !creating && isGone(card)
  const shown = draft.shown
  const withFields =
    shown !== undefined ||
    (creating && draft.state !== "hidden" && draft.state !== "purged")
  const refsReading = useRefsRead(card.status) === "reading"
  // Відмову вводу людина мусить побачити: поле на той час уже показує інше.
  const [inputLost, setInputLost] = useState(false)
  const leaving = useNavigation().useLeaving()
  const change = (changes: readonly FormChange[], done?: boolean) => {
    // Відкритий перелік вибору — портал `body`: `inert` картки його не дістає.
    if (leaving) return false
    const taken = draft.change(changes, done).every((answer) => answer === "ok")
    setInputLost(!taken)
    return taken
  }
  const onInput = (
    field: string,
    value: unknown,
    error?: CommandError,
    done?: boolean
  ) =>
    change([{ field, value, ...(error === undefined ? {} : { error }) }], done)
  const onCommit = () => form.commit()
  const { error, fieldErrors } = draft
  const columnOf = (field: string): HeaderColumn => ({
    ...fields.find(({ name }) => name === field)!,
    readOnly: places.some(
      ({ type, name, readOnly }) =>
        type === "field" && name === field && readOnly === true
    ),
  })
  const sectionNamed = (section: string) =>
    entry.tabularSections.find(({ name }) => name === section)!
  const waiting = { draft, card, posting }
  const needsOf = ({ type, name }: Pick<FormPlace, "type" | "name">) =>
    type === "field"
      ? fieldNeeds(columnOf(name), waiting, catalog)
      : sectionNeeds(sectionNamed(name), waiting)
  // У порядку форми: на першому стане фокус.
  const refusedFields = places.filter(
    ({ type, name, readOnly }) =>
      type === "field" &&
      readOnly !== true &&
      fieldNeeds(columnOf(name), waiting, catalog).refused !== undefined
  )
  const atField =
    error !== undefined &&
    refusedFields.some(({ name }) => fieldErrors[name] === error)
  const shownSections = places.flatMap((place) =>
    place.type === "field"
      ? []
      : entry.tabularSections
          .filter(({ name }) => name === place.name)
          .map((section) => ({ place, section }))
  )

  // Відмову ТЧ каже її таблиця, а тої, якої форма не має, — смуга.
  const refusedSections =
    error === undefined
      ? []
      : shownSections.filter(
          ({ section }) => entryLines(section, waiting)?.error === error
        )

  // Порядок колонок, який бачить людина: вибір знає сама таблиця.
  const [orders, setOrders] = useState<
    Readonly<Record<string, readonly string[] | undefined>>
  >({})
  const onOrder = useCallback(
    (section: string, names: readonly string[] | undefined) =>
      setOrders((before) =>
        before[section] === names ? before : { ...before, [section]: names }
      ),
    []
  )
  const problemAt = {
    id: useId(),
    section: shownSections.find(({ place }) => place.tab === open)?.section
      .name,
  }

  const tables = new Map<string, SectionPlaces>(
    shownSections.flatMap(({ place: { table }, section }) => {
      const lines = entryLines(section, waiting)
      if (lines === undefined || lines.blocked !== undefined) return []
      const columns = namedColumns(section, table?.columns)
      const editable = editableColumns(
        section,
        columns,
        table?.readOnly,
        catalog
      )
      return [
        [
          section.name,
          {
            columns:
              orders[section.name] ?? columns.map((column) => column.name),
            edits: (rowId, column) => {
              const line = lines.lines.find(({ key }) => key === rowId)
              return (
                line !== undefined &&
                editable.has(column) &&
                !isUnknownValue(line.values, column)
              )
            },
          },
        ],
      ]
    })
  )
  const onCard: CardPlaces = {
    places,
    hasEditor: (field) =>
      hasEditor(columnOf(field), card, draft, catalog, posting),
    tableOf: (section) => tables.get(section),
  }
  const reasons = cardReasons(draft, onCard)
  const reasonsAt = (type: FormPlace["type"], name: string) =>
    reasons.filter(
      ({ spot }) => spot?.at.type === type && spot.at.name === name
    )

  // Чого людина на закритій вкладці не бачить, а без того далі не піде.
  const waits = places.map((place) => ({
    tab: place.tab,
    mark:
      reasonsAt(place.type, place.name).length > 0
        ? ("card.tabRefused" as const)
        : tabMark(needsOf(place)),
  }))
  const marks = new Map<string, string>(
    TAB_MARKS.flatMap((key) =>
      waits.flatMap(({ tab, mark }): [string, string][] =>
        mark === key ? [[tab, message(key)]] : []
      )
    )
  )

  const notes = new Map<string, string>()
  for (const { tab } of places) {
    const count = reasons.filter(({ spot }) => spot?.at.tab === tab).length
    if (count > 0)
      notes.set(tab, message("card.tabReasons", { count: String(count) }))
  }

  // Поле видно, а редактора немає: відмову каже смуга, тож вона називає й поле.
  const refusedView =
    atField || error === undefined
      ? undefined
      : fields.find(({ name }) => fieldErrors[name] === error)

  useHeldLayout(root)
  const related = useRelatedTabs(
    { object, id, rowScope },
    root,
    relatedShown.waits
  )
  // Чиста картка перехід уже відпустила: введене тепер зникло б без питання.
  useBlockedInput(root, leaving)
  useLayoutEffect(() => {
    // Картка стала на місце форми свого запису: фокус — туди, де він був.
    if (id !== undefined && !creating) takeFocus(object, id, root.current)
  }, [object, id, creating, root])
  const loadFailure = useFormCode(object, form)
  const actions = useRef<HTMLDivElement | null>(null)
  // Дія чи відкритий вибір зникли — фокус лишається в картці.
  const returnFocus = useReturnFocus(() => () => [root.current])
  const [goal, setGoal] = useState<LinesGoal>()
  // Натиск «До наступної» сам забирає фокус із поля, тож місце тримаємо тут.
  const lastSpot = useRef<CardSpot>(undefined)
  const onFocus = (event: FocusEvent) => {
    returnFocus(event)
    // Подія React іде й з порталу: вікно з карткою цілі має свої поля.
    if (root.current?.contains(event.target) === true)
      lastSpot.current = spotAt(event.target, places) ?? lastSpot.current
  }
  const goTo = (spot: CardSpot) => {
    const { at, rowId, column } = spot
    lastSpot.current = spot
    show(at.tab, () => {
      if (at.type === "section")
        return setGoal({ section: at.name, rowId, column })
      const slot = [
        ...(root.current?.querySelectorAll<HTMLElement>("[data-field-slot]") ??
          []),
      ].find((one) => one.dataset.fieldSlot === at.name)
      slot?.querySelector<HTMLElement>("[data-field]")?.focus()
      slot?.scrollIntoView?.({ block: "nearest" })
    })
  }
  const firstSpot = nextReason(draft, onCard, reasons, undefined)
  const [refusedField] = atField ? refusedFields : []
  const [refusedSection] = refusedSections
  const asked = useRefusalFocus(
    draft,
    root,
    actions,
    firstSpot !== undefined
      ? () => goTo(firstSpot)
      : refusedField !== undefined
        ? () => goTo({ at: refusedField })
        : refusedSection !== undefined
          ? // Про рядки каже їхня таблиця: місця в них сервер певно не називає.
            () => show(refusedSection.place.tab, () => {})
          : undefined
  )
  const acts = cardActs(draft, form, asked, () => setInputLost(false), discard)
  const objectTitle = useObjectTitles()(entry, folder)
  // Лише з `shown`: рядок закритого вигляду дав би значення.
  const titleOf = useRecordTitle()
  const name = creating ? message("card.new") : titleOf(shown, entry)
  // Незбережених карток може бути кілька, і питають вони поспіль: однакові
  // питання людина мала б за одне. Схований запис імені не має.
  const subject = name ? `${objectTitle}: ${name}` : objectTitle
  const withMovements =
    posting !== undefined &&
    id !== undefined &&
    !creating &&
    registers.length > 0
  return createElement(
    "div",
    {
      ref: root,
      role: "group",
      "aria-labelledby": headingId,
      // Остання ціль фокусу, чий елемент зник.
      tabIndex: -1,
      className: "simetra-card",
      onFocus,
      "data-region": "card",
      "data-object": object,
      "data-key": id,
      "data-state": row?.state,
      "data-draft": draft.state,
      "data-stage": creating ? draft.stage : undefined,
      ...viewMarkers(card.status, row === undefined ? [] : [row]),
    },
    props.page || gone ? createElement(BackToList, { object, gone }) : null,
    createElement(RecordHeading, {
      id: headingId,
      over: objectTitle,
      name,
      marks: createElement(RecordMarks, {
        entry,
        draft,
        momentElsewhere: withMovements,
      }),
      menu: offersMenu({ entry, card, draft })
        ? createElement(CardMenu, {
            ...{ entry, draft, rowScope },
            // Відкрите меню — теж портал, а дія йде повз `change`.
            onRun: leaving ? () => {} : acts.mark,
            leaving,
          })
        : null,
    }),
    // Ім'я запису першим: у вузькій вкладці видно лише початок.
    props.page
      ? createElement(
          PageTitle,
          null,
          name ? `${name} — ${objectTitle}` : objectTitle
        )
      : null,
    props.scope ?? null,
    createElement(
      "div",
      { "data-region": "card-status", className: "simetra-card__bar" },
      createElement(Status, {
        object,
        card,
        draft,
        entry,
        rowScope,
        posting,
        refusal:
          reasons.length === 0 && (atField || refusedSections.length > 0)
            ? undefined
            : error,
        reasons,
        onNext:
          firstSpot === undefined
            ? undefined
            : () => goTo(nextReason(draft, onCard, reasons, lastSpot.current)!),
        sections: shownSections.map(({ section }) => section),
        refusedSections: refusedSections.map(({ section: s }) =>
          title(`catalog.${object}.${s.name}`, s.title, s.name)
        ),
        inputLost,
        refusalField:
          refusedView &&
          title(
            `catalog.${object}.${refusedView.name}`,
            refusedView.attribute.title,
            refusedView.name
          ),
      }),
      createElement(Actions, {
        object,
        entry,
        rowScope,
        card,
        draft,
        acts,
        posting,
        actionsRef: actions,
      })
    ),
    !creating && row === undefined && card.status === "loading"
      ? createElement(
          "div",
          { "data-loading": "card", className: "simetra-card__loading" },
          createElement(Skeleton, { lines: 6 })
        )
      : null,
    withFields
      ? createElement(FormCodeNotice, {
          load: loadFailure,
          handlerFailed: draft.handlerFailed,
        })
      : null,
    withFields
      ? createElement(FormFillNotice, {
          fill: draft.fill,
          onWithoutSource: props.onWithoutSource,
        })
      : null,
    !withFields
      ? null
      : createElement(FormBody, {
          object,
          entry,
          layout,
          open,
          marks,
          notes,
          onOpen: choose,
          movements: withMovements
            ? createElement(Movements, {
                ...{ registers, object, id, draft, rowScope },
              })
            : null,
          related: related.draw,
          field: (name) =>
            createElement(Field, {
              key: name,
              object,
              id,
              column: columnOf(name),
              shown,
              card,
              draft,
              onInput,
              onCommit,
              rowScope,
              refsReading,
              posting,
              needs: fieldNeeds(columnOf(name), waiting, catalog),
              reasons: reasonsAt("field", name),
            }),
          table: ({ section: name, columns, readOnly }, alone) => {
            const section = sectionNamed(name)
            const lines = entryLines(section, waiting)
            const placed = reasonsAt("section", name)
            if (lines !== undefined)
              // Місця сталі: таблиця введених рядків конфлікту не помічає й
              // фокуса не губить.
              return createElement(
                Fragment,
                { key: name },
                createElement(LinesTable, {
                  object,
                  section,
                  columns,
                  readOnly,
                  alone,
                  shown: lines,
                  decision:
                    lines.choice === undefined
                      ? null
                      : createElement(LinesChoiceBar, {
                          ...{ object, section, choice: lines.choice },
                          transfer: acts.transfer,
                          dropped: lines.server?.read
                            ? lines.server.differences.serverOnly.length
                            : 0,
                        }),
                  refusalLead: refusalLead(
                    lines.error,
                    failedAttempt(draft, row)
                  ),
                  ...{ problemAt, onOrder, reasons: placed },
                  refusal: reasons.length === 0 ? undefined : error,
                  goal,
                  rowScope,
                  header: draft.values,
                  change,
                  commit: onCommit,
                }),
                lines.server === undefined
                  ? null
                  : createElement(ServerLinesTable, {
                      ...{ object, section, columns, rowScope },
                      server: lines.server,
                      entered: { shown: lines, reasons: placed, readOnly },
                    })
              )
            // Кінцева форма рядків не показує: читати їх не можна.
            if (creating) return null
            return createElement(Section, {
              key: name,
              object,
              section,
              columns,
              alone,
              data: card.tabularSections[name],
              unread: sectionNeeds(section, waiting).unread,
              problemAt,
              rowScope,
            })
          },
        }),
    related.window,
    question.asking
      ? createElement(QuestionDialog, {
          about: "exit",
          subject,
          text: ["exit.text"],
          onStay: question.stay,
          onLeave: question.leave,
        })
      : discarding
        ? createElement(QuestionDialog, {
            about: "discard",
            subject,
            text: ["discard.text"],
            onStay: () => setDiscarding(false),
            onLeave: () => {
              setDiscarding(false)
              form.getState().cancel?.()
            },
          })
        : null
  )
}
