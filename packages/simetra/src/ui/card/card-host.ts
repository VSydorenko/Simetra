import {
  createElement,
  Fragment,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react"
import {
  useRow,
  useWriter,
  type CardSection,
  type UseRowResult,
} from "simetra/data/react"
import type {
  CatalogEntry,
  CatalogEntrySection,
  CatalogIndex,
  CommandError,
} from "simetra/model"
import { isUnknownValue } from "simetra/data"
import { useCatalogEntry, useCatalogIndex } from "../catalog"
import {
  FieldView,
  includedTarget,
  useRefsReading,
  HostFieldEditor,
  RefView,
  cardFields,
  isEditableType,
  isLongText,
  isNumeric,
  labelBy,
  refInclude,
  refPresentation,
  rowScopeOf,
  type FieldColumn,
  type RowScope,
} from "../fields"
import {
  draftOwner,
  isTabularTooLarge,
  type CardDraftState,
  type FormController,
  type FormStage,
  type FormState,
  type MessageKey,
  type ShownRow,
} from "simetra/ui/model"
import { useExitQuestion } from "../exit-question"
import { useTexts } from "../messages"
import { useNavigation } from "../navigation"
import { Button, type ButtonProps } from "../primitives/button"
import { Field as FieldFrame } from "../primitives/field"
import { HostStatus } from "../primitives/host-status"
import { Notice, stateTone } from "../primitives/notice"
import { Skeleton } from "../primitives/skeleton"
import { RefusalText } from "../refusal"
import { useReturnFocus } from "../return-focus"
import { viewMarkers } from "../view-markers"
import { stateMessageKey, type DisplayState } from "../list/state-cell"
import { useCardForm } from "./use-card-form"
import { ExitDialog } from "./exit-dialog"
import { takeFocus } from "./focus-handover"

export interface CardHostProps {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** The row key. */
  id: string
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
  attribute.insert &&
  (attribute.update || (draft.stage === "new" && draft.state !== "saving")) &&
  isEditableType(attribute, catalog)

// Поле має редактор лише за правом атрибута й відповіддю ядра на це поле
// (§5.2); поле, яке чернетка вже тримає, лишається редагованим. Тип, якого
// зріз не редагує, — показ.
const hasEditor = (
  column: FieldColumn,
  card: UseRowResult,
  draft: FormState,
  catalog: CatalogIndex
) =>
  isNew(draft)
    ? hasNewEditor(column, draft, catalog)
    : column.attribute.update &&
      (card.fieldWritable(column.name) === "ok" ||
        draft.edited.has(column.name)) &&
      isEditableType(column.attribute, catalog) &&
      !isUnread(column, draft)

function Field(props: {
  object: string
  column: FieldColumn
  /** The row under the draft; a new record has none until it is read. */
  shown: ShownRow | undefined
  card: UseRowResult
  draft: FormState
  /** Takes the input of the field, or says on the card that it was not taken. */
  onInput(field: string, value: unknown, error?: CommandError): void
  rowScope: RowScope | null | undefined
  /** The targets of the card are not read yet: see `useRefsReading`. */
  refsReading: boolean
}): ReactElement {
  const { object, column, shown, card, draft, onInput, rowScope, refsReading } =
    props
  const { attribute, name } = column
  const { title } = useTexts()
  const unread = isUnread(column, draft)
  const editable = hasEditor(column, card, draft, useCatalogIndex())
  const value = draft.values[name]
  const left = draft.leftOut.find(({ field }) => field === name)
  // Без контрола відмову ні з чим зв'язати: її каже наполегливий регіон.
  const error = editable ? draft.fieldErrors[name] : undefined
  const long = isLongText(attribute)
  // Ціль читається разом із рядком; щойно вибраний ключ поле читає саме.
  const target = includedTarget(shown?.refs?.[name], refsReading)
  // Найменша висота слота однакова для контрола, показу й скелетона: зміна
  // редагованості чи дочитування не рухає сусідів. Довге значення в показі
  // переноситься: інакше картку лише для читання не прочитати до кінця.
  const box = (content: ReactElement) =>
    createElement(
      "div",
      {
        className: [
          "simetra-card__value",
          long ? "simetra-card__value--long" : "",
          editable || unread ? "" : "simetra-card__value--view",
        ]
          .filter(Boolean)
          .join(" "),
        "data-numeric": isNumeric(attribute) ? "" : undefined,
      },
      content
    )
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
      // Біля поля — його відмова: кодек T0 чи `command.invalid` з `path`.
      error:
        error === undefined
          ? undefined
          : createElement(
              "span",
              { "data-field-error": error.code },
              createElement(RefusalText, { error })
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
                  target,
                  onChange: (next, codec) => onInput(name, next, codec),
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
    // `conflict`: поточний серверний рядок поруч із правкою — лише
    // перечитаний, бо до того сховище показує базу користувача.
    shown !== undefined && draft.serverRead && draft.edited.has(name)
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
          shown.staleFields.includes(name) || !Object.hasOwn(shown.values, name)
            ? createElement(Skeleton, { lines: 1 })
            : createElement(
                "span",
                { "data-server": name },
                createElement(RefView, {
                  attribute,
                  value: shown.values[name],
                  unknown: isUnknownValue(shown.values, name),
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

/**
 * Whether the read error is about this section: over `TABULAR_LINES_MAX` the
 * server does not cut the lines but refuses (P4-D spec §5.2).
 */
function isTooLarge(
  error: UseRowResult["error"],
  section: CatalogEntrySection
): error is NonNullable<UseRowResult["error"]> & { reason?: string } {
  return (
    error !== undefined &&
    "reason" in error &&
    isTabularTooLarge(error) &&
    (error.path === undefined ||
      (error.pathKind === "attribute" && error.path === section.name))
  )
}

function Section(props: {
  object: string
  section: CatalogEntrySection
  data: CardSection | undefined
  card: UseRowResult
}): ReactElement {
  const { object, section, data, card } = props
  const { title } = useTexts()
  const headingId = useId()
  const path = `catalog.${object}.${section.name}`
  const heading = createElement(
    "h2",
    { id: headingId, className: "simetra-card__section-title" },
    title(path, section.title, section.name)
  )
  const error = card.error
  // Таблиця показує причину, а не неповні рядки.
  if (isTooLarge(error, section)) {
    return createElement(
      "div",
      { className: "simetra-card__section" },
      heading,
      createElement(
        "div",
        { "data-section": section.name, "data-section-state": error.reason },
        createElement(
          Notice,
          { tone: "warning", code: error.code },
          createElement(RefusalText, { error })
        )
      )
    )
  }
  const lines = [...(data?.lines ?? [])].sort(
    (a, b) =>
      Number(a.values[section.lineNumberName]) -
      Number(b.values[section.lineNumberName])
  )
  const columns = cardFields(section)
  const cell = (column: FieldColumn) => ({
    key: column.name,
    "data-numeric": isNumeric(column.attribute) ? "" : undefined,
  })
  return createElement(
    "div",
    { className: "simetra-card__section" },
    heading,
    // Широка таблиця прокручується у своїй рамці, а не разом зі сторінкою.
    // WebKit сам не дає такій рамці фокуса, тож клавіатура дістала б лише
    // видимі колонки.
    createElement(
      "div",
      {
        role: "region",
        "aria-labelledby": headingId,
        tabIndex: 0,
        className: "simetra-card__table-box",
      },
      createElement(
        "table",
        {
          "data-section": section.name,
          "aria-labelledby": headingId,
          className: "simetra-card__table",
        },
        createElement(
          "thead",
          null,
          createElement(
            "tr",
            null,
            ...columns.map((c) =>
              createElement(
                "th",
                { ...cell(c), scope: "col" },
                title(`${path}.${c.name}`, c.attribute.title, c.name)
              )
            )
          )
        ),
        createElement(
          "tbody",
          null,
          ...lines.map((line) =>
            createElement(
              "tr",
              { key: line.key, "data-line-key": line.key },
              ...columns.map((c) =>
                createElement(
                  "td",
                  cell(c),
                  createElement(FieldView, {
                    attribute: c.attribute,
                    value: line.values[c.name],
                    unknown: isUnknownValue(line.values, c.name),
                  })
                )
              )
            )
          )
        )
      )
    )
  )
}

/** The place of a tabular section of a new record. */
function NewSection(props: {
  object: string
  section: CatalogEntrySection
}): ReactElement {
  const { object, section } = props
  const { title } = useTexts()
  return createElement(
    "div",
    { className: "simetra-card__section" },
    createElement(
      "h2",
      { className: "simetra-card__section-title" },
      title(`catalog.${object}.${section.name}`, section.title, section.name)
    ),
    createElement(
      "p",
      { "data-section": section.name, "data-section-state": "new" },
      createElement(Text, { messageKey: "state.linesLater" })
    )
  )
}

/** What the buttons do in this frame; `undefined` — the form does not offer it. */
type CardActs = Pick<
  FormState,
  "cancel" | "transfer" | "dismiss" | "retry" | "reread" | "acknowledge"
> & {
  readonly save: () => void
}

interface ItemProps {
  object: string
  card: UseRowResult
  draft: FormState
  acts: CardActs
}

const item = (messageKey: MessageKey, props: ButtonProps) =>
  createElement(Button, props, createElement(Text, { messageKey }))

/**
 * Why the changes cannot be transferred, and the sections whose entered lines
 * «Take server version» would drop: said before the user chooses.
 */
function TransferBlocked(props: {
  object: string
  sections: FormState["transferBlockedBy"]
}): ReactElement {
  const { object, sections } = props
  const { message, title } = useTexts()
  const names = useCatalogEntry(object)
    .tabularSections.filter(({ name }) => sections.has(name))
    .map((s) => title(`catalog.${object}.${s.name}`, s.title, s.name))
  return createElement(
    Notice,
    { tone: "warning" },
    createElement(
      "span",
      { "data-hint": "transfer-blocked" },
      `${message("lines.transferBlocked")} ${names.join(", ")}`
    )
  )
}

// Дії картки. Умови поза станом чернетки (`isStale`, `canX`) — тут; який стан
// що показує, каже `CARD_STATES`.
const ITEMS = {
  // Несумісний клієнт (`docs/architecture/client-data.md` «Звірка сумісності й
  // контракт сесії») не пише: вимогу оновити застосунок каже стан хоста.
  save: ({ card, draft, acts }: ItemProps) =>
    card.isStale
      ? null
      : item("action.save", {
          variant: "primary",
          busy: draft.state === "saving",
          onClick: acts.save,
          disabled: !draft.canSave,
        }),
  // «Повторити» — лише `retry` ядра, без умови редагованості (ЗП-1).
  // Чернетка дає її лише без правок: правки шле «Зберегти» (ЗП-2).
  retry: ({ acts }: ItemProps) =>
    acts.retry ? item("action.retry", { onClick: acts.retry }) : null,
  cancel: ({ acts }: ItemProps) =>
    acts.cancel
      ? item("action.cancel", { variant: "ghost", onClick: acts.cancel })
      : null,
  // «Взяти серверне» — те саме скидання чернетки й мутації, що й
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
  // Рядка більше немає: лишається тільки піти. Чернетку вже скинуто, тож
  // сторож виходу не питає.
  openList: ({ object }: ItemProps) => {
    const navigation = useNavigation()
    return item("action.openList", {
      onClick: () => navigation.openList(object),
    })
  },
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
}

/** What a card shows in each draft state: a new state needs its row here. */
export const CARD_STATES = {
  idle: { items: ["save", "cancel"] },
  // `label` називає картку й тоді, коли рядок показує іншу мутацію: відмова
  // запису поза карткою старша за власну спробу чернетки.
  saving: { label: "pending", items: ["save"] },
  failed: { label: "failed", items: ["save", "retry", "cancel"] },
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
  new: ["save", "cancel"],
  checking: ["reread"],
  final: ["dismiss", "openList"],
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
  // безпеки, чию дію дає смуга стану.
  if (card.row.state === "removed") return ["openList"]
  const { items }: CardStateEntry = CARD_STATES[draft.state]
  return acts.acknowledge === undefined ? items : [...items, "acknowledge"]
}

function Actions(
  props: ItemProps & { actionsRef: RefObject<HTMLDivElement | null> }
) {
  const { object, card, draft, acts, actionsRef } = props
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
      createElement(ITEMS[name], { key: name, object, card, draft, acts })
    )
  )
}

/** What the status of a new record says before its row is read. */
function newRecordKey(draft: FormState): MessageKey | undefined {
  if (draft.state === "purged") return undefined
  if (draft.state === "hidden") return "state.hidden"
  if (draft.state === "saving") return "state.pending"
  if (draft.stage === "new")
    return draft.state === "failed" ? "state.failed" : undefined
  if (draft.stage === "final") {
    if (draft.created) return "state.createdUnseen"
    // Доки відмову не знято, те саме каже вона сама.
    return draft.error === undefined ? "outcome.fateUnknown" : undefined
  }
  if (!draft.created) return "state.unknown"
  return draft.reread === undefined ? "state.created" : "state.createdUnread"
}

/**
 * The read state of the card and the state of its draft: one component with
 * the list, so the card passes only its own text, refresh and refusal.
 */
function Status(
  props: Pick<ItemProps, "card" | "draft"> & {
    entry: CatalogEntry
    /** The refusal of the write that no field shows. */
    refusal: FormState["error"]
    /** The title of the field it is about, when the card shows the field. */
    refusalField: string | undefined
    /** The last input was not taken. */
    inputLost: boolean
  }
): ReactElement {
  const { card, draft, entry, refusal, refusalField, inputLost } = props
  const { row } = card
  const { shown } = draft
  const state: CardStateEntry = CARD_STATES[draft.state]
  // Серверний рядок конфлікту ще читається: картка каже читання, не стару базу.
  const unreadKey = draft.serverRead ? undefined : state.unreadKey
  const key = isNew(draft)
    ? newRecordKey(draft)
    : row === undefined
      ? undefined
      : (unreadKey ?? stateMessageKey(state.label ?? row.state))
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
    draft.storeAhead || row?.state === "hidden" || row?.state === "removed"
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
        error: entry.tabularSections.some((s) => isTooLarge(card.error, s))
          ? undefined
          : card.error,
        status:
          card.status === "refreshing" &&
          (row?.state === "hidden" || unreadKey !== undefined)
            ? "ready"
            : card.status,
      } as const)
  const hint = (name: string, messageKey: MessageKey) =>
    createElement(
      "span",
      { "data-hint": name },
      createElement(Text, { messageKey })
    )
  return createElement(HostStatus, {
    view,
    refusal,
    refusalField,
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
        : createElement("span", null, createElement(Text, { messageKey: key })),
      // Стан мутації старший за `stale` у назві, але факт застарілості рядка
      // показується підказкою поруч (`docs/architecture/page-hosts.md` «Стан →
      // показ → дії»).
      shown?.stale === true && key !== undefined && key !== "state.stale"
        ? hint("stale", "state.stale")
        : null,
      // Рядок новіший за базу правки: база не рухається, тож збереження дасть
      // `conflict`.
      draft.storeAhead ? hint("store-ahead", "state.storeAhead") : null,
      inputLost ? hint("input-lost", "state.inputLost") : null
    ),
  })
}

/**
 * Puts the focus on the first field with a refusal after a refused save
 * (visual language spec §5.10). Returns what the user's write calls first.
 */
function useRefusalFocus(
  draft: FormState,
  root: RefObject<HTMLElement | null>,
  actions: RefObject<HTMLElement | null>,
  /** The first field with a refusal, when the write was refused by a field. */
  refused: string | undefined
): () => void {
  // Лише запис, який почала людина в цій картці: відмова з журналу чи запису
  // поза карткою фокуса не рухає.
  const asked = useRef(false)
  useLayoutEffect(() => {
    if (!asked.current || draft.state === "saving") return
    asked.current = false
    if (refused === undefined) return
    // Хто вже пише деінде, місця не втрачає. Сама картка — теж «фокус упав»:
    // на неї він вертається, коли зникла натиснута дія.
    const active = document.activeElement
    if (
      active !== null &&
      active !== document.body &&
      active !== root.current &&
      actions.current?.contains(active) !== true
    )
      return
    ;[
      ...(root.current?.querySelectorAll<HTMLElement>("[data-field-slot]") ??
        []),
    ]
      .find((slot) => slot.dataset.fieldSlot === refused)
      ?.querySelector<HTMLElement>("[data-field]")
      ?.focus()
  })
  return () => {
    asked.current = true
  }
}

/** The actions of the frame: each answers the input the form did not take. */
function cardActs(
  draft: FormState,
  form: FormController,
  asked: () => void,
  answered: () => void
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
    cancel: act(draft.cancel),
    transfer: act(draft.transfer),
    dismiss: act(draft.dismiss),
    reread: act(draft.reread),
    acknowledge: act(draft.acknowledge),
  }
}

/**
 * The standard card of an object (P4-D spec §5.2): the title of the object with
 * the presentation of the row, the header fields in catalog order with the card
 * draft, and every tabular section read-only. The fields stand in two columns
 * in a wide container. Leaving it with unsaved work asks the user. A `hidden` card shows no value
 * of the row or the draft; a purged or `removed` one drops the draft. Another
 * runtime, object or key is another card with a clean draft. Needs
 * `CatalogProvider`, `NavigationProvider`, `DataRuntimeProvider` and the
 * stylesheet `simetra/ui/styles.css`, the only owner of the sizes.
 */
export function CardHost(props: CardHostProps): ReactElement {
  const { object, id } = props
  // Чернетка належить одному власнику (рантайм, об'єкт, ключ): інший власник
  // — новий екземпляр із чистою формою й поколінням, а не скидання в рендері.
  // Тож і незакомічений рендер іншого ключа не чіпає поточної чернетки.
  const owner = draftOwner(useWriter(), object, id)
  return createElement(CardBody, { key: owner, object, id })
}

function CardBody(props: CardHostProps): ReactElement {
  const { object, id } = props
  const entry = useCatalogEntry(object)
  const catalog = useCatalogIndex()
  const query = useMemo(() => cardQuery(entry, catalog), [entry, catalog])
  const card = useRow({ object, id, ...query })
  const { state: draft, form } = useCardForm({ object, id, ...query })
  return createElement(CardScreen, { object, id, card, draft, form })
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
  /** What stands under the heading: the scope of a new record. */
  scope?: ReactElement
  /** Gets the element of the card. */
  place?: RefObject<HTMLDivElement | null>
}): ReactElement {
  const { object, id, card, draft, form } = props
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
  const question = useExitQuestion({
    atRisk: form.atRisk,
    closed: () => card.now().purged,
  })
  const { title } = useTexts()
  const headingId = useId()
  const row = card.row
  const shown = draft.shown
  // Кореня скоупу без ключа ще немає, тож і його скоуп невідомий.
  const rowScope = rowScopeOf(entry, id ?? "", draft.values)
  const withFields =
    shown !== undefined ||
    (creating && draft.state !== "hidden" && draft.state !== "purged")
  const refsReading = useRefsReading(card.status)
  // Відмову вводу людина мусить побачити: поле на той час уже показує інше.
  const [inputLost, setInputLost] = useState(false)
  const onInput = (field: string, value: unknown, error?: CommandError) => {
    const [answer] = draft.change([
      { field, value, ...(error === undefined ? {} : { error }) },
    ])
    setInputLost(answer !== "ok")
  }
  const { error, fieldErrors } = draft
  const refusedFields = fields.filter(
    (column) =>
      fieldErrors[column.name] !== undefined &&
      hasEditor(column, card, draft, catalog)
  )
  const atField =
    error !== undefined &&
    refusedFields.some(({ name }) => fieldErrors[name] === error)

  // Поле видно, а редактора немає: відмову каже смуга, тож вона називає й поле.
  const refusedView =
    atField || error === undefined
      ? undefined
      : fields.find(({ name }) => fieldErrors[name] === error)

  const ownRoot = useRef<HTMLDivElement | null>(null)
  const root = props.place ?? ownRoot
  useLayoutEffect(() => {
    // Картка стала на місце форми свого запису: фокус — туди, де він був.
    if (id !== undefined && !creating) takeFocus(object, id, root.current)
  }, [object, id, creating, root])
  const actions = useRef<HTMLDivElement | null>(null)
  // Дія чи відкритий вибір зникли — фокус лишається в картці.
  const onFocus = useReturnFocus(() => () => [root.current])
  const asked = useRefusalFocus(
    draft,
    root,
    actions,
    atField ? refusedFields[0]?.name : undefined
  )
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
    createElement(
      "h1",
      { id: headingId, className: "simetra-card__heading" },
      createElement(
        "span",
        { className: "simetra-card__object" },
        title(`catalog.${object}`, entry.title, entry.name)
      ),
      " ",
      // Представлення — значення рядка, тож лише з `shown`: `refPresentation`
      // схованого рядка дала б його ключ, а закритого вигляду — значення.
      createElement(
        "span",
        { className: "simetra-card__name" },
        creating
          ? createElement(Text, { messageKey: "card.new" })
          : shown === undefined
            ? null
            : refPresentation(shown, entry)
      )
    ),
    props.scope ?? null,
    createElement(
      "div",
      { "data-region": "card-status", className: "simetra-card__bar" },
      createElement(Status, {
        card,
        draft,
        entry,
        refusal: atField ? undefined : error,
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
        card,
        draft,
        acts: cardActs(draft, form, asked, () => setInputLost(false)),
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
    !withFields
      ? null
      : createElement(
          "div",
          { "data-region": "card-header", className: "simetra-card__fields" },
          ...fields.map((column) =>
            createElement(Field, {
              key: column.name,
              object,
              column,
              shown,
              card,
              draft,
              onInput,
              rowScope,
              refsReading,
            })
          )
        ),
    !withFields
      ? null
      : entry.tabularSections.map((section) =>
          createElement(creating ? NewSection : Section, {
            key: section.name,
            object,
            section,
            data: card.tabularSections[section.name],
            card,
          })
        ),
    question.asking
      ? createElement(ExitDialog, {
          onStay: question.stay,
          onLeave: question.leave,
        })
      : null
  )
}
