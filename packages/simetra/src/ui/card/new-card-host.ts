import {
  createElement,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactElement,
} from "react"
import {
  useCan,
  useCardReaders,
  useRow,
  useWriter,
  type CardReaders,
} from "simetra/data/react"
import { scopeFieldOf, type CatalogEntry } from "simetra/model"
import { draftOwner } from "simetra/ui/model"
import { useCatalogEntry, useCatalogIndex } from "../catalog"
import { RefView, rowScopeOf } from "../fields"
import { useTexts } from "../messages"
import { useNavigation } from "../navigation"
import { Button } from "../primitives/button"
import { HostStatus } from "../primitives/host-status"
import { Skeleton } from "../primitives/skeleton"
import { RefusalText } from "../refusal"
import { useNewRecordScope } from "../selected-scope"
import { CardScreen, cardQuery } from "./card-host"
import { useNewCardForm } from "./use-new-card-form"

export interface NewCardHostProps {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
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
  const { object } = props
  const entry = useCatalogEntry(object)
  const writer = useWriter()
  const { open, reason } = useCardReaders()
  const selected = useNewRecordScope(entry)
  const [chosen, setChosen] = useState(selected.scope)
  const can = useCan("create", object, { scope: chosen ?? null })
  const owner = draftOwner(writer, object, `new ${chosen ?? ""}`)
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
    opened !== owner
  )
    setOpened(owner)

  if (open === undefined)
    return createElement(NoForm, {
      entry,
      object,
      status: reason === undefined ? "loading" : "purged",
      reason,
    })
  if (selected.missing && chosen === undefined)
    return createElement(NoForm, {
      entry,
      object,
      status: "ready",
      missing: selected.missing,
    })
  if (opened !== owner)
    return createElement(NoForm, {
      entry,
      object,
      status: can === "denied" ? "ready" : "loading",
      denied: can === "denied",
    })
  return createElement(NewCard, {
    key: owner,
    object,
    entry,
    scope: chosen,
    selected: selected.scope,
    open,
    onReopen: setChosen,
  })
}

/** The place of the form while there is none, with the reason. */
function NoForm(props: {
  object: string
  entry: CatalogEntry
  status: "loading" | "ready" | "purged"
  reason?: CardReaders["reason"]
  denied?: boolean
  /** The object the user has to choose a row of first. */
  missing?: CatalogEntry | undefined
}): ReactElement {
  const { object, entry, status, reason, denied, missing } = props
  const { message, title } = useTexts()
  const navigation = useNavigation()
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
    createElement(
      "h1",
      { id: headingId, className: "simetra-card__heading" },
      title(`catalog.${object}`, entry.title, entry.name)
    ),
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
      actions:
        status === "ready"
          ? createElement(
              Button,
              { onClick: () => navigation.openList(object) },
              message("action.openList")
            )
          : null,
    }),
    status === "loading" ? createElement(Skeleton, { lines: 6 }) : null
  )
}

function NewCard(props: {
  object: string
  entry: CatalogEntry
  scope: string | undefined
  /** The scope selected now. */
  selected: string | undefined
  open: NonNullable<CardReaders["open"]>
  onReopen(scope: string | undefined): void
}): ReactElement {
  const { object, entry, scope, selected, open, onReopen } = props
  const catalog = useCatalogIndex()
  const navigation = useNavigation()
  const query = useMemo(() => cardQuery(entry, catalog), [entry, catalog])
  const { state, form } = useNewCardForm({ object, entry, scope, query, open })
  // Доки ключа немає, читати нічого.
  const card = useRow({ object, id: state.key ?? null, ...query })

  // Порожня форма йде за вибором; у зміненої скоуп лишається той, який людина
  // бачила, коли вводила.
  const untouched =
    state.stage === "new" && state.state === "idle" && state.edited.size === 0
  useLayoutEffect(() => {
    if (untouched && selected !== scope) onReopen(selected)
  }, [untouched, selected, scope, onReopen])

  // Адреса запису — лише коли втрачати нічого: картка за нею монтується наново.
  const { key } = state
  const settled =
    state.stage === "existing" &&
    state.state === "idle" &&
    state.edited.size === 0 &&
    state.leftOut.length === 0
  useEffect(() => {
    if (settled && key !== undefined)
      navigation.openCard(object, key, { replace: true })
  }, [settled, key, navigation, object])

  return createElement(CardScreen, {
    object,
    id: key,
    card,
    draft: state,
    form,
    ...(scope === undefined
      ? {}
      : { scope: createElement(ScopeLine, { object, entry, scope }) }),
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
