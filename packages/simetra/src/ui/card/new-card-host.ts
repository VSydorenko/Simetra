import {
  createElement,
  Fragment,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react"
import {
  useCardReaders,
  useRow,
  useWriter,
  type CardReaders,
} from "simetra/data/react"
import {
  scopeFieldOf,
  standardAttribute,
  type CatalogEntry,
  type FillSource,
} from "simetra/model"
import {
  draftOwner,
  type FormController,
  type FormState,
} from "simetra/ui/model"
import { PageTitle, useCatalogEntry, useCatalogIndex } from "../catalog"
import { RefView, rowScopeOf } from "../fields"
import { refRowTest } from "../fields/ref-search"
import { WithoutWindows } from "../fields/ref-windows"
import { folderFlag, isFolder, takesFolders } from "../folder"
import { useTexts } from "../messages"
import { useNavigation, type NewCardSource } from "../navigation"
import { HostStatus } from "../primitives/host-status"
import { Skeleton } from "../primitives/skeleton"
import { RefusalText } from "../refusal"
import { useNewRecordScope, type NewRecordScope } from "../selected-scope"
import { BackToList } from "./back-to-list"
import { scopeFrom, SourceLine } from "./based-on"
import { RecordScreen, cardQuery } from "./card-host"
import { useOperationRight } from "../operation-right"
import { leaveFocus } from "./focus-handover"
import { useObjectTitles } from "./record-heading"
import { useNewCardForm, type InitialValues } from "./use-new-card-form"

export interface NewCardHostProps {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** The host is the page: it names the browser tab (`PageTitle`) and offers the way to the list. An embedded host does neither. */
  page?: boolean
  /** A folder of a catalog that has them, not an item; elsewhere it means nothing. */
  folder?: boolean | undefined
  /**
   * The key of the folder the record goes into. One the user cannot pick in the
   * field leaves the field empty.
   */
  parent?: string | undefined
  /**
   * The day `YYYY-MM-DD` the date of a new document opens with, read once;
   * without it — the day of the project zone now. A route rendered on the
   * server gives the day it read in its loader, so that both sides of a
   * midnight show the same one.
   */
  today?: string | undefined
  /**
   * The saved record the server fills the new one from: of an object that
   * `basedOn` of this one names, any other is dropped. The new record goes into
   * its scope when both have the same kind of scope. Another source is another
   * form.
   */
  source?: Omit<NewCardSource, "subject"> | undefined
  /** The source is not known yet: the form waits for it. */
  waits?: boolean | undefined
}

/** What only a window of the platform gives the host; not public. */
export interface HostNewCardProps extends Omit<
  NewCardHostProps,
  "folder" | "parent" | "source"
> {
  /**
   * Values the form opens with, by attribute, read once: they go with the save,
   * yet the user has not entered them, so an untouched form is left without a
   * question. A value a create may not write or the field cannot hold is left
   * out.
   */
  initial?: InitialValues | undefined
  /** The record it is filled from, judged by the catalog. */
  source?: FillSource | undefined
  /** Opens the same record without the source, when that is unavailable. */
  onWithoutSource?: (() => void) | undefined
  /** What `initial` was asked by: another one is another form. */
  asked?: string
  /** The scope of the record, over the selected one. */
  scope?: string | undefined
  /** The form comes in the place of one whose button was pressed. */
  takesFocus?: boolean
  /** The card of the saved record does not come in the place of the form. */
  inWindow?: boolean
  /** Gets the form while it stands: the window asks it for the key at a close. */
  formRef?: RefObject<FormController | null>
}

/**
 * The standard card of a new record (P4-D spec §5.2): the fields a create may
 * write, over the same screen as `CardHost`. The record goes into the scope
 * that was selected when the form opened, and its name stands over the fields;
 * another selection opens an untouched form anew and leaves an edited one in its
 * scope. Once the saved row is read and nothing is left to save or to tell, the
 * address becomes that of its card. Leaving it with unsaved work asks the user.
 * Needs the providers of `CardHost`, and `SelectedScopeProvider` for an object
 * that belongs to a scope.
 */
export function NewCardHost(props: NewCardHostProps): ReactElement {
  const { object, page, folder = false, parent, today, waits = false } = props
  const entry = useCatalogEntry(object)
  const { byRef } = useCatalogIndex()
  const basis = props.source && byRef.get(props.source.object)
  const given = basis?.basisOf?.includes(entry.id) ? props.source : undefined
  const sourceId = given && JSON.stringify([given.object, given.key])
  const [without, setWithout] = useState<string>()
  const source = sourceId === without ? undefined : given
  const { scope } = useNewRecordScope(entry)
  const flag = folder && takesFolders(entry) ? folderFlag(entry) : undefined
  const field = standardAttribute(entry, "parent")
  const asked = field === undefined ? undefined : parent
  const read = useRow({ object, id: asked ?? null })
  const kind = entry.scopeKindName
  const fits =
    field !== undefined &&
    read.row !== undefined &&
    refRowTest(
      field,
      entry,
      kind === undefined || scope === undefined ? null : { kind, value: scope },
      { values: {} }
    )(read.row)
  return createElement(HostNewCard, {
    object,
    page,
    today,
    // Без заповнення — той самий запис: скоуп лишається від джерела.
    scope: given && scopeFrom(entry, basis!, given.scope),
    source: source && {
      object: { kind: basis!.kind, name: basis!.name },
      id: source.key,
    },
    onWithoutSource: source && (() => setWithout(sourceId)),
    // Натиснута кнопка зникла разом зі старою формою
    takesFocus: given !== undefined && source === undefined,
    waits:
      waits ||
      (asked !== undefined &&
        read.row === undefined &&
        read.status === "loading"),
    asked: JSON.stringify([
      flag !== undefined,
      asked,
      source && [source.object, source.key],
    ]),
    initial: {
      ...(flag === undefined ? {} : { [flag.name]: true }),
      ...(fits ? { [field.name]: asked } : {}),
    },
  })
}

/** {@link NewCardHost} for a window of the platform, with any initial values. */
export function HostNewCard(props: HostNewCardProps): ReactElement {
  const { object, page, waits = false, asked = "" } = props
  const entry = useCatalogEntry(object)
  const writer = useWriter()
  const { open, reason } = useCardReaders()
  const selected = useNewRecordScope(entry, props.scope)
  const [chosen, setChosen] = useState(selected.scope)
  const can = useOperationRight(entry, "create", chosen ?? null)
  const owner = draftOwner(writer, object, `new ${chosen ?? ""} ${asked}`)
  const folder = isFolder(entry, props.initial)
  // Право судить відкриття форми, а не її життя: перечитані права не сміють
  // прибрати введене з екрана. Збереження без права відмовить сервер.
  const [opened, setOpened] = useState<string>()
  const allowed = can === "allowed" || can === "server-decides"
  // Доки форми немає, екран іде за вибором: відмова одного скоупу не сміє
  // лишитись на екрані для іншого.
  if (opened !== owner && chosen !== selected.scope) setChosen(selected.scope)
  else if (
    open !== undefined &&
    allowed &&
    selected.missing === undefined &&
    !waits &&
    opened !== owner
  )
    setOpened(owner)

  if (open === undefined)
    return createElement(NoForm, {
      entry,
      folder,
      object,
      page,
      status: reason === undefined ? "loading" : "purged",
      reason,
    })
  if (selected.missing && chosen === undefined)
    return createElement(NoForm, {
      entry,
      folder,
      object,
      page,
      status: "ready",
      missing: selected.missing,
    })
  if (opened !== owner)
    return createElement(NoForm, {
      entry,
      folder,
      object,
      page,
      status: can === "denied" ? "ready" : "loading",
      denied: can === "denied",
    })
  return createElement(NewCard, {
    key: owner,
    object,
    page,
    entry,
    scope: chosen,
    selected: selected.scope,
    open,
    onReopen: setChosen,
    initial: props.initial,
    today: props.today,
    source: props.source,
    onWithoutSource: props.onWithoutSource,
    takesFocus: props.takesFocus === true,
    inWindow: props.inWindow === true,
    formRef: props.formRef,
  })
}

/** The place of the form while there is none, with the reason. */
function NoForm(props: {
  object: string
  page: boolean | undefined
  entry: CatalogEntry
  folder: boolean
  status: "loading" | "ready" | "purged"
  reason?: CardReaders["reason"]
  denied?: boolean
  /** The object the user has to choose a row of first. */
  missing?: NewRecordScope["missing"]
}): ReactElement {
  const { object, entry, status, reason, denied, missing } = props
  const { message, title } = useTexts()
  const objectTitle = useObjectTitles()(entry, props.folder)
  const headingId = useId()
  return createElement(
    "div",
    {
      role: "group",
      "aria-labelledby": headingId,
      className: "simetra-card",
      "data-region": "card",
      "data-object": object,
      "data-stage": "closed",
    },
    props.page ? createElement(BackToList, { object }) : null,
    createElement(
      "h1",
      { id: headingId, className: "simetra-card__heading" },
      objectTitle
    ),
    props.page ? createElement(PageTitle, null, objectTitle) : null,
    createElement(HostStatus, {
      view: {
        status,
        isStale: false,
        refresh: () => {},
        ...(reason === undefined ? {} : { reason }),
      },
      note:
        denied === true
          ? createElement(
              "span",
              { "data-hint": "create-denied" },
              createElement(RefusalText, {
                error: { code: "command.forbidden" },
              })
            )
          : missing === undefined
            ? null
            : createElement(
                "span",
                { "data-hint": "scope-missing" },
                `${message("state.chooseScope")}: ${title(
                  `catalog.${missing.kind}.${missing.name}`,
                  missing.title,
                  missing.name
                )}`
              ),
    }),
    status === "loading" ? createElement(Skeleton, { lines: 6 }) : null
  )
}

/** Nothing is left to save, to answer or to tell: the card may be replaced. */
const isSettled = ({ stage, state, unsent, leftOut }: FormState) =>
  stage === "existing" && state === "idle" && !unsent && leftOut.length === 0

/**
 * The page may become that of the card without the user: a save is under way,
 * its outcome is being found out, or the card is opening.
 */
const isMoving = (state: FormState) =>
  state.state === "saving" ||
  state.state === "unknown" ||
  state.stage === "checking" ||
  isSettled(state)

function NewCard(props: {
  object: string
  page: boolean | undefined
  entry: CatalogEntry
  scope: string | undefined
  /** The scope selected now. */
  selected: string | undefined
  open: NonNullable<CardReaders["open"]>
  onReopen(scope: string | undefined): void
  initial: InitialValues | undefined
  today: string | undefined
  source: HostNewCardProps["source"]
  onWithoutSource: HostNewCardProps["onWithoutSource"]
  takesFocus: boolean
  inWindow: boolean
  formRef: HostNewCardProps["formRef"]
}): ReactElement {
  const { object, entry, scope, selected, open, onReopen } = props
  const { initial, today, source, takesFocus, inWindow, formRef } = props
  const catalog = useCatalogIndex()
  const navigation = useNavigation()
  const query = useMemo(() => cardQuery(entry, catalog), [entry, catalog])
  const { state, form } = useNewCardForm({
    ...{ object, entry, scope, initial, today, source, query, open },
  })
  useImperativeHandle(formRef, () => form, [form])
  // Доки ключа немає, читати нічого.
  const card = useRow({ object, id: state.key ?? null, ...query })

  // Порожня форма йде за вибором; у зміненої скоуп лишається той, який людина
  // бачила, коли вводила. `unsent`, а не `edited`: друге рядків ТЧ не рахує.
  const untouched =
    state.stage === "new" && state.state === "idle" && !state.unsent
  useLayoutEffect(() => {
    if (untouched && selected !== scope) onReopen(selected)
  }, [untouched, selected, scope, onReopen])

  // Адреса запису — лише коли втрачати нічого: картка за нею монтується наново.
  const { key } = state
  const settled = isSettled(state)
  const place = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (takesFocus) place.current?.focus()
  }, [takesFocus])
  useEffect(() => {
    if (!settled || key === undefined) return
    let mounted = true
    navigation.openCard(object, key, {
      replace: true,
      // Картка вантажиться, а форма ще жива: людина могла набирати далі або
      // піти сама.
      still: () => {
        if (!mounted || !isSettled(form.getState())) return false
        // У вікні картка на місце форми не стане: залишене забрало б фокус
        // згодом, коли людина сама відкриє цей запис.
        if (!inWindow) leaveFocus(object, key, place.current)
        return true
      },
    })
    return () => {
      mounted = false
    }
  }, [settled, key, navigation, object, form, inWindow])

  const screen = createElement(RecordScreen, {
    object,
    page: props.page,
    id: key,
    card,
    draft: state,
    form,
    place,
    onWithoutSource: props.onWithoutSource,
    ...(scope === undefined && source === undefined
      ? {}
      : {
          scope: createElement(
            Fragment,
            null,
            scope !== undefined &&
              createElement(ScopeLine, { object, entry, scope }),
            source !== undefined &&
              createElement(SourceLine, {
                source: {
                  object: `${source.object.kind}.${source.object.name}`,
                  key: source.id,
                },
              })
          ),
        }),
  })
  // Вікно поля зникло б разом зі сторінкою. У вікні сторінка лишається, а
  // закриття чекає верхнього вікна (`HostWindow`).
  return createElement(WithoutWindows, {
    when: !inWindow && isMoving(state),
    children: screen,
  })
}

/** The scope the record is created in: the user sees it before the first save. */
function ScopeLine(props: {
  object: string
  entry: CatalogEntry
  scope: string
}): ReactElement | null {
  const { object, entry, scope } = props
  const { title } = useTexts()
  const field = scopeFieldOf(entry)
  const attribute = entry.attributes.find(({ name }) => name === field)
  if (attribute === undefined) return null
  return createElement(
    "p",
    {
      "data-region": "card-scope",
      "data-scope": scope,
      className: "simetra-card__scope",
    },
    createElement(
      "span",
      { className: "simetra-card__server-label" },
      title(
        `catalog.${object}.${attribute.name}`,
        attribute.title,
        attribute.name
      )
    ),
    " ",
    createElement(RefView, {
      attribute,
      value: scope,
      rowScope: rowScopeOf(entry, "", { [attribute.name]: scope }),
    })
  )
}
