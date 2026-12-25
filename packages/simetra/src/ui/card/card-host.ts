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
} from "simetra/model"
import { useCatalogEntry, useCatalogIndex } from "../catalog"
import {
  FieldView,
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
  type MessageKey,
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
import {
  useCardDraft,
  type CardDraft,
  type CardDraftState,
  type ShownRow,
} from "./use-card-draft"
import { ExitDialog } from "./exit-dialog"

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
const isUnread = ({ attribute, name }: FieldColumn, draft: CardDraft) =>
  attribute.load === "lazy" && !Object.hasOwn(draft.values, name)

// Поле має редактор лише за правом атрибута й відповіддю ядра на це поле
// (§5.2); поле, яке чернетка вже тримає, лишається редагованим. Тип, якого
// зріз не редагує, — показ.
const hasEditor = (
  column: FieldColumn,
  card: UseRowResult,
  draft: CardDraft,
  catalog: CatalogIndex
) =>
  column.attribute.update &&
  (card.fieldWritable(column.name) === "ok" || draft.edited.has(column.name)) &&
  isEditableType(column.attribute, catalog) &&
  !isUnread(column, draft)

function Field(props: {
  object: string
  column: FieldColumn
  shown: ShownRow
  card: UseRowResult
  draft: CardDraft
  rowScope: RowScope | null | undefined
  /** The card was read at least once: a target it lacks now is not on the way. */
  wasRead: boolean
}): ReactElement {
  const { object, column, shown, card, draft, rowScope, wasRead } = props
  const { attribute, name } = column
  const { title } = useTexts()
  const unread = isUnread(column, draft)
  const editable = hasEditor(column, card, draft, useCatalogIndex())
  const value = draft.values[name]
  // Без контрола відмову ні з чим зв'язати: її каже наполегливий регіон.
  const error = editable ? draft.fieldErrors[name] : undefined
  const long = isLongText(attribute)
  // Ціль читається разом із рядком; щойно вибраний ключ поле читає саме.
  // Перше читання картки несе рядок раніше за цілі, тож `null` під ним — ще не
  // «немає». Пізніші перечитування його не гасять: ключ відсутньої цілі
  // блимав би на кожному збереженні.
  const known = shown.refs?.[name]
  const target =
    known === null &&
    !wasRead &&
    (card.status === "loading" || card.status === "refreshing")
      ? "reading"
      : known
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
                  onChange: (next, codec) => draft.setValue(name, next, codec),
                })
              )
          : box(createElement(RefView, { attribute, value, rowScope, target })),
    }),
    shown.staleFields.includes(name)
      ? createElement(
          "span",
          { "data-hint": "stale", className: "simetra-card__hint" },
          createElement(Text, { messageKey: "state.stale" })
        )
      : null,
    // `conflict`: поточний серверний рядок поруч із правкою — лише
    // перечитаний, бо до того сховище показує базу користувача.
    draft.serverRead && draft.edited.has(name)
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
                  rowScope,
                  // Рядок цілі з іншим ключем поле відкидає саме.
                  target,
                })
              )
        )
      : null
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

interface ItemProps {
  object: string
  card: UseRowResult
  draft: CardDraft
}

const item = (messageKey: MessageKey, props: ButtonProps) =>
  createElement(Button, props, createElement(Text, { messageKey }))

// Дії картки. Умови поза станом чернетки (`isStale`, `canX`) — тут; який стан
// що показує, каже `CARD_STATES`.
const ITEMS = {
  // Несумісний клієнт (`docs/architecture/client-data.md` «Звірка сумісності й
  // контракт сесії») не пише: вимогу оновити застосунок каже стан хоста.
  save: ({ card, draft }: ItemProps) =>
    card.isStale
      ? null
      : item("action.save", {
          variant: "primary",
          busy: draft.state === "saving",
          onClick: draft.save,
          disabled: !draft.canSave,
        }),
  // «Повторити» — лише `retry` ядра, без умови редагованості (ЗП-1).
  // Чернетка дає її лише без правок: правки шле «Зберегти» (ЗП-2).
  retry: ({ draft }: ItemProps) =>
    draft.canRetry ? item("action.retry", { onClick: draft.retry }) : null,
  cancel: ({ draft }: ItemProps) =>
    draft.canCancel
      ? item("action.cancel", { variant: "ghost", onClick: draft.cancel })
      : null,
  // «Взяти серверне» — те саме скидання чернетки й мутації, що й
  // «Скасувати»: поля повертаються до серверного рядка. Перечитування не
  // чекає: доти поля на мить показують стару базу.
  takeServer: ({ draft }: ItemProps) =>
    item("action.takeServer", { onClick: draft.cancel }),
  overwrite: ({ draft }: ItemProps) =>
    item("action.overwrite", {
      onClick: draft.overwrite,
      disabled: !draft.canOverwrite,
    }),
  dismiss: ({ draft }: ItemProps) =>
    item("action.dismiss", { onClick: draft.dismiss }),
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
    items: ["save", "takeServer", "overwrite"],
  },
  unknown: { label: "unknown", items: ["save", "dismiss"] },
  purged: { items: [] },
  hidden: { items: ["save", "cancel"] },
} satisfies Record<CardDraftState, CardStateEntry>

function Actions(
  props: ItemProps & { actionsRef: RefObject<HTMLDivElement | null> }
) {
  const { object, card, draft, actionsRef } = props
  // `removed` — стан рядка, а не чернетки: її `purged` ділить із винятком
  // безпеки, чию дію дає смуга стану.
  const { items }: CardStateEntry =
    card.row?.state === "removed"
      ? { items: ["openList"] }
      : CARD_STATES[draft.state]
  if (card.row === undefined || items.length === 0) return null
  return createElement(
    "div",
    {
      ref: actionsRef,
      "data-region": "card-actions",
      className: "simetra-card__actions",
    },
    items.map((name) =>
      createElement(ITEMS[name], { key: name, object, card, draft })
    )
  )
}

/**
 * The read state of the card and the state of its draft: one component with
 * the list, so the card passes only its own text, refresh and refusal.
 */
function Status(
  props: Pick<ItemProps, "card" | "draft"> & {
    entry: CatalogEntry
    /** The refusal of the write that no field shows. */
    refusal: CardDraft["error"]
    /** The title of the field it is about, when the card shows the field. */
    refusalField: string | undefined
  }
): ReactElement {
  const { card, draft, entry, refusal, refusalField } = props
  const { row } = card
  const { shown } = draft
  const state: CardStateEntry = CARD_STATES[draft.state]
  // Серверний рядок конфлікту ще читається: картка каже читання, не стару базу.
  const unreadKey = draft.serverRead ? undefined : state.unreadKey
  const key =
    row === undefined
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
  const view = {
    ...card,
    error: entry.tabularSections.some((s) => isTooLarge(card.error, s))
      ? undefined
      : card.error,
    status:
      card.status === "refreshing" &&
      (row?.state === "hidden" || unreadKey !== undefined)
        ? "ready"
        : card.status,
  } as const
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
      draft.storeAhead ? hint("store-ahead", "state.storeAhead") : null
    ),
  })
}

/**
 * Puts the focus on the first field with a refusal after a refused save
 * (visual language spec §5.10). Returns the draft whose writes the user starts.
 */
function useRefusalFocus(
  draft: CardDraft,
  root: RefObject<HTMLElement | null>,
  actions: RefObject<HTMLElement | null>,
  /** The first field with a refusal, when the write was refused by a field. */
  refused: string | undefined
): CardDraft {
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
  const ask = (write: () => void) => () => {
    asked.current = true
    write()
  }
  return {
    ...draft,
    save: ask(draft.save),
    overwrite: ask(draft.overwrite),
    retry: ask(draft.retry),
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
  const fields = useMemo(() => cardFields(entry), [entry])
  const card = useRow({ object, id, ...query })
  const draft = useCardDraft({ object, id, card })
  const question = useExitQuestion({
    atRisk: draft.atRisk,
    closed: () => card.now().purged,
  })
  const { title } = useTexts()
  const headingId = useId()
  const row = card.row
  const shown = draft.shown
  const rowScope = rowScopeOf(entry, id, draft.values)
  const [wasRead, setWasRead] = useState(false)
  if (!wasRead && card.status === "ready") setWasRead(true)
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

  const root = useRef<HTMLDivElement | null>(null)
  const actions = useRef<HTMLDivElement | null>(null)
  // Дія чи відкритий вибір зникли — фокус лишається в картці.
  const onFocus = useReturnFocus(() => () => [root.current])
  const written = useRefusalFocus(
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
        shown === undefined ? null : refPresentation(shown, entry)
      )
    ),
    createElement(
      "div",
      { "data-region": "card-status", className: "simetra-card__bar" },
      createElement(Status, {
        card,
        draft,
        entry,
        refusal: atField ? undefined : error,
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
        draft: written,
        actionsRef: actions,
      })
    ),
    row === undefined && card.status === "loading"
      ? createElement(
          "div",
          { "data-loading": "card", className: "simetra-card__loading" },
          createElement(Skeleton, { lines: 6 })
        )
      : null,
    shown === undefined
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
              rowScope,
              wasRead,
            })
          )
        ),
    shown === undefined
      ? null
      : entry.tabularSections.map((section) =>
          createElement(Section, {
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
