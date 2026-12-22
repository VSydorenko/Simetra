import { createElement, Fragment, useMemo, type ReactElement } from "react"
import {
  useRow,
  useWriter,
  type CardSection,
  type DataWriter,
  type UseRowResult,
} from "simetra/data/react"
import type { CatalogEntry, CatalogEntrySection } from "simetra/model"
import { useCatalogEntry } from "../catalog"
import {
  FieldEditor,
  FieldView,
  cardFields,
  isEditableType,
  labelBy,
  type FieldColumn,
} from "../fields"
import {
  isTabularTooLarge,
  offersReadRetry,
  type MessageKey,
} from "simetra/ui/model"
import { useTexts } from "../messages"
import { Field as FieldFrame } from "../primitives/field"
import { CopyCodeButton, RefusalText } from "../refusal"
import { viewMarkers } from "../view-markers"
import {
  stateMessageKey,
  UpdateRequiredLabel,
  type DisplayState,
} from "../list/state-cell"
import {
  useCardDraft,
  type CardDraft,
  type CardDraftState,
  type ShownRow,
} from "./use-card-draft"
import { useExitQuestion } from "./exit-question"

export interface CardHostProps {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** The row key. */
  id: string
}

/**
 * The read of a card: every tabular section of the object. One function for
 * the host and the route loader (P4-D spec §6), so the views a loader
 * preloads are the views the host subscribes to.
 */
export function cardQuery(entry: CatalogEntry): {
  tabularSections: readonly string[]
} {
  return { tabularSections: entry.tabularSections.map((s) => s.name) }
}

function Text(props: { messageKey: MessageKey }) {
  return useTexts().message(props.messageKey)
}

function Button(props: {
  messageKey: MessageKey
  onClick(): void
  disabled?: boolean
}) {
  return createElement(
    "button",
    { type: "button", onClick: props.onClick, disabled: props.disabled },
    createElement(Text, { messageKey: props.messageKey })
  )
}

/** The message of a state whose server row is still being read. */
function unreadKey(draft: CardDraft): MessageKey | undefined {
  const state: CardStateEntry = CARD_STATES[draft.state]
  return draft.serverRead ? undefined : state.unreadKey
}

/** The status line of the card: which message the header state shows. */
function statusKey(
  card: UseRowResult,
  draft: CardDraft
): MessageKey | undefined {
  if (card.status === "purged") return "state.purged"
  const row = card.row
  if (row === undefined)
    return card.status === "loading" ? "state.loading" : undefined
  const state: CardStateEntry = CARD_STATES[draft.state]
  // Серверний рядок конфлікту ще читається: показуємо читання, не стару базу.
  return unreadKey(draft) ?? stateMessageKey(state.label ?? row.state)
}

function Field(props: {
  object: string
  column: FieldColumn
  shown: ShownRow
  card: UseRowResult
  draft: CardDraft
}): ReactElement {
  const { object, column, shown, card, draft } = props
  const { attribute, name } = column
  const { title } = useTexts()
  // Поле редаговане лише за правом атрибута й відповіддю ядра на це поле
  // (§5.2); поле, яке чернетка вже тримає, лишається редагованим. Тип, якого
  // зріз не редагує, — показ.
  const editable =
    attribute.update &&
    (card.fieldWritable(name) === "ok" || draft.edited.has(name)) &&
    isEditableType(attribute)
  const value = draft.values[name]
  const error = draft.fieldErrors[name]
  return createElement(
    "div",
    { "data-field-slot": name },
    createElement(FieldFrame, {
      label: title(`catalog.${object}.${name}`, attribute.title, name),
      labelBy: labelBy(attribute),
      // Біля поля — його відмова: кодек T0 чи `command.invalid` з `path`.
      error:
        error === undefined
          ? undefined
          : createElement(
              "span",
              { role: "alert", "data-field-error": error.code },
              createElement(RefusalText, { error })
            ),
      children: editable
        ? (control) =>
            createElement(FieldEditor, {
              ...control,
              attribute,
              value,
              onChange: (next, codec) => draft.setValue(name, next, codec),
            })
        : createElement(FieldView, { attribute, value }),
    }),
    // Код — лише відмови запису: відмова кодека вводу на сервері не була.
    error !== undefined && error === draft.error
      ? createElement(CopyCodeButton, { code: error.code })
      : null,
    shown.staleFields.includes(name)
      ? createElement(
          "span",
          { "data-hint": "stale" },
          createElement(Text, { messageKey: "state.stale" })
        )
      : null,
    // `conflict`: поточний серверний рядок поруч із правкою — лише
    // перечитаний, бо до того сховище показує базу користувача.
    draft.serverRead && draft.edited.has(name)
      ? createElement(
          "span",
          { "data-server": name },
          createElement(FieldView, { attribute, value: shown.values[name] })
        )
      : null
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
  const error = card.error
  // Понад `TABULAR_LINES_MAX` сервер не обрізає, а відмовляє (П4-D §5.2):
  // таблиця показує причину, а не неповні рядки.
  if (
    error !== undefined &&
    "reason" in error &&
    isTabularTooLarge(error) &&
    (error.path === undefined ||
      (error.pathKind === "attribute" && error.path === section.name))
  ) {
    return createElement(
      "div",
      { "data-section": section.name, "data-section-state": error.reason },
      createElement(RefusalText, { error }),
      createElement(CopyCodeButton, { code: error.code })
    )
  }
  const lines = [...(data?.lines ?? [])].sort(
    (a, b) =>
      Number(a.values[section.lineNumberName]) -
      Number(b.values[section.lineNumberName])
  )
  const columns = cardFields(section)
  return createElement(
    "table",
    { "data-section": section.name },
    createElement(
      "thead",
      null,
      createElement(
        "tr",
        null,
        ...columns.map((c) =>
          createElement(
            "th",
            { key: c.name },
            title(
              `catalog.${object}.${section.name}.${c.name}`,
              c.attribute.title,
              c.name
            )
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
              { key: c.name },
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
}

interface ItemProps {
  card: UseRowResult
  draft: CardDraft
}

// Пункти картки. Умови поза станом чернетки (`isStale`, `needsRefresh`,
// `serverRead`, `canX`) — тут; який стан що показує, каже `CARD_STATES`.
const ITEMS = {
  reload: () =>
    createElement(Button, {
      messageKey: "action.reloadPage",
      // Виняток безпеки скидає стан сторінки цілком (як і в списку).
      onClick: () => window.location.reload(),
    }),
  // Несумісний клієнт (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»): запис не пройде, тож замість дії —
  // вимога оновити застосунок.
  save: ({ card, draft }: ItemProps) =>
    card.isStale
      ? createElement(UpdateRequiredLabel)
      : createElement(Button, {
          messageKey: "action.save",
          onClick: draft.save,
          disabled: !draft.canSave,
        }),
  // Відмова без місця біля поля (`DataError` стану запису чи відмова без
  // `path`) — біля «Зберегти».
  saveError: ({ draft }: ItemProps) =>
    draft.error === undefined ||
    Object.values(draft.fieldErrors).some((e) => e === draft.error)
      ? null
      : createElement(
          Fragment,
          null,
          createElement(
            "span",
            { role: "alert", "data-save-error": draft.error.code },
            createElement(RefusalText, { error: draft.error })
          ),
          createElement(CopyCodeButton, { code: draft.error.code })
        ),
  // Перечитування — не запис, тож охорона запису його не вимикає: так
  // картка виходить і з `needsRefresh`, і з конфлікту, чиє перечитування
  // не дійшло (П4-D §5.4).
  refresh: ({ card, draft }: ItemProps) =>
    card.needsRefresh || unreadKey(draft) !== undefined
      ? createElement(Button, {
          messageKey: "action.refreshCard",
          onClick: card.refresh,
        })
      : null,
  // «Повторити» — лише `retry` ядра, без власних умов (ЗП-1).
  retry: ({ draft }: ItemProps) =>
    draft.canRetry
      ? createElement(Button, {
          messageKey: "action.retry",
          onClick: draft.retry,
        })
      : null,
  cancel: ({ draft }: ItemProps) =>
    draft.canCancel
      ? createElement(Button, {
          messageKey: "action.cancel",
          onClick: draft.cancel,
        })
      : null,
  // «Взяти серверне» — те саме скидання чернетки й мутації, що й
  // «Скасувати»: поля повертаються до серверного рядка. Перечитування не
  // чекає: доти поля на мить показують стару базу.
  takeServer: ({ draft }: ItemProps) =>
    createElement(Button, {
      messageKey: "action.takeServer",
      onClick: draft.cancel,
    }),
  overwrite: ({ draft }: ItemProps) =>
    createElement(Button, {
      messageKey: "action.overwrite",
      onClick: draft.overwrite,
      disabled: !draft.canOverwrite,
    }),
  dismiss: ({ draft }: ItemProps) =>
    createElement(Button, {
      messageKey: "action.dismiss",
      onClick: draft.dismiss,
    }),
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
  /**
   * The items stand on their own, outside the card actions, even without a
   * row.
   */
  readonly bare?: true
  /** The items of the state, in DOM order. */
  readonly items: readonly (keyof typeof ITEMS)[]
}

/** What a card shows in each draft state: a new state needs its row here. */
export const CARD_STATES = {
  idle: { items: ["save", "refresh", "cancel"] },
  // `label` називає картку й тоді, коли рядок показує іншу мутацію: відмова
  // запису поза карткою старша за власну спробу чернетки.
  saving: { label: "pending", items: ["save", "refresh"] },
  failed: {
    label: "failed",
    items: ["save", "saveError", "refresh", "retry", "cancel"],
  },
  conflict: {
    unreadKey: "state.refreshing",
    items: ["save", "saveError", "refresh", "takeServer", "overwrite"],
  },
  unknown: {
    label: "unknown",
    items: ["save", "saveError", "refresh", "dismiss"],
  },
  purged: { bare: true, items: ["reload"] },
  hidden: { items: ["save", "refresh", "cancel"] },
} satisfies Record<CardDraftState, CardStateEntry>

function Actions({ card, draft }: ItemProps) {
  const state: CardStateEntry = CARD_STATES[draft.state]
  if (state.bare !== true && card.row === undefined) return null
  const items = state.items.map((name) =>
    createElement(ITEMS[name], { key: name, card, draft })
  )
  return state.bare === true
    ? createElement(Fragment, null, items)
    : createElement("div", { "data-region": "card-actions" }, items)
}

// Номер рантайму для ключа картки: writer — один на рантайм, а WeakMap не
// тримає рантайму після його заміни. Лічильник модуля не дає двом рантаймам
// одного номера.
const writerNumbers = new WeakMap<DataWriter, number>()
let lastWriterNumber = 0
function writerNumber(writer: DataWriter): number {
  let n = writerNumbers.get(writer)
  if (n === undefined) {
    n = ++lastWriterNumber
    writerNumbers.set(writer, n)
  }
  return n
}

/**
 * The standard card of an object (P4-D spec §5.2): the header fields in
 * catalog order with the card draft, and every tabular section
 * read-only. Leaving it with unsaved work asks the user. A `hidden` card shows no value
 * of the row or the draft; a purged or `removed` one drops the draft. Another
 * runtime, object or key is another card with a clean draft. Needs
 * `CatalogProvider`, `NavigationProvider` and `DataRuntimeProvider`.
 */
export function CardHost(props: CardHostProps): ReactElement {
  const { object, id } = props
  // Чернетка належить одному власнику (рантайм, об'єкт, ключ): інший власник
  // — новий екземпляр із чистою формою й поколінням, а не скидання в рендері.
  // Тож і незакомічений рендер іншого ключа не чіпає поточної чернетки.
  const owner = JSON.stringify([writerNumber(useWriter()), object, id])
  return createElement(CardBody, { key: owner, object, id })
}

function CardBody(props: CardHostProps): ReactElement {
  const { object, id } = props
  const entry = useCatalogEntry(object)
  const query = useMemo(() => cardQuery(entry), [entry])
  const fields = useMemo(() => cardFields(entry), [entry])
  const card = useRow({ object, id, ...query })
  const draft = useCardDraft({ object, id, card })
  const exitQuestion = useExitQuestion(draft.atRisk, card.status === "purged")
  const key = statusKey(card, draft)
  const row = card.row
  const shown = draft.shown
  // Стан мутації старший за `stale` у назві, але факт застарілості рядка
  // показується підказкою поруч (`docs/architecture/page-hosts.md` «Стан → показ → дії»).
  // Понад межу рядків говорить сама таблиця, а не статус.
  const readError =
    card.status === "error" &&
    card.error !== undefined &&
    !isTabularTooLarge(card.error)
      ? card.error
      : undefined
  const staleHint =
    shown?.stale === true && key !== undefined && key !== "state.stale"
  return createElement(
    "div",
    {
      "data-region": "card",
      "data-object": object,
      "data-key": id,
      "data-state": row?.state,
      "data-draft": draft.state,
      ...viewMarkers(card.status, row === undefined ? [] : [row]),
    },
    createElement(
      "div",
      { "data-region": "card-status" },
      // Живі регіони стоять у DOM завжди (як і в панелі списку).
      createElement(
        "span",
        { "aria-live": "polite", "data-card": "status" },
        key === undefined || key === "state.purged"
          ? null
          : createElement(Text, { messageKey: key }),
        staleHint
          ? createElement(
              "span",
              { "data-hint": "stale" },
              createElement(Text, { messageKey: "state.stale" })
            )
          : null,
        // Рядок новіший за базу правки: база не рухається, тож збереження
        // дасть `conflict`.
        draft.storeAhead
          ? createElement(
              "span",
              { "data-hint": "store-ahead" },
              createElement(Text, { messageKey: "state.storeAhead" })
            )
          : null,
        readError !== undefined
          ? createElement(
              "span",
              { "data-error": readError.code },
              createElement(RefusalText, { error: readError })
            )
          : null
      ),
      // Кнопка стоїть поза живим регіоном: оголошується лише текст.
      readError !== undefined
        ? createElement(CopyCodeButton, { code: readError.code })
        : null,
      // Помилка першого завантаження не має рядка, тож `Actions` порожні:
      // повтор стоїть у статусі, як у панелі списку.
      // Несумісний клієнт нічого не читає (stale-object): повтор був би
      // мертвою кнопкою.
      offersReadRetry(card)
        ? createElement(Button, {
            messageKey: "action.retry",
            onClick: card.refresh,
          })
        : null,
      createElement(
        "span",
        {
          "aria-live": "assertive",
          "data-card": "security",
          "data-reason": card.status === "purged" ? card.reason : undefined,
        },
        key === "state.purged" ? createElement(Text, { messageKey: key }) : null
      )
    ),
    row === undefined && card.status === "loading"
      ? createElement("div", { "data-loading": "card" })
      : null,
    shown === undefined
      ? null
      : createElement(
          "div",
          { "data-region": "card-header" },
          ...fields.map((column) =>
            createElement(Field, {
              key: column.name,
              object,
              column,
              shown,
              card,
              draft,
            })
          )
        ),
    createElement(Actions, { card, draft }),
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
    exitQuestion
  )
}
