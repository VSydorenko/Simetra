import { createElement, useMemo, type ReactElement } from "react"
import { useDataRuntime, type RowView } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { useCatalogEntry, useCatalogIndex } from "../catalog"
import { rowScopeOf } from "../fields"
import { isFolder } from "../folder"
import { useCreateOffers, type CreateOffer } from "../list/create-button"
import { useTexts } from "../messages"
import { useNavigation, type NewCardSource } from "../navigation"
import { useRecordTitles } from "../record-title"
import { useSingularTitles } from "./record-heading"

/** A record that may be created from the one on the screen. */
export interface BasedOnOffer extends CreateOffer {
  /** The id of the object to create. */
  readonly id: string
  /** «Create: Payment». */
  readonly title: string
}

/**
 * The scope the new record gets from its source: only one of the same kind says
 * anything about it.
 */
export const scopeFrom = (
  target: CatalogEntry,
  source: CatalogEntry,
  scope: string | undefined
): string | undefined =>
  target.scopeKindId !== undefined && target.scopeKindId === source.scopeKindId
    ? scope
    : undefined

/**
 * What may be created from the saved row: the objects whose `basedOn` names its
 * object, by the rule of «Create» in a list. A folder and a row whose values are
 * not shown give nothing.
 */
export function useBasedOnOffers(
  entry: CatalogEntry | undefined,
  row: RowView | undefined
): readonly BasedOnOffer[] {
  const { byId } = useCatalogIndex()
  const { message } = useTexts()
  const titleOf = useSingularTitles()
  const subject = useDataRuntime()?.subject
  const targets = useMemo(() => {
    if (
      entry?.basisOf === undefined ||
      row === undefined ||
      row.state === "hidden" ||
      row.state === "removed" ||
      subject === undefined ||
      isFolder(entry, row.values)
    )
      return []
    const scope = rowScopeOf(entry, row.key, row.values)?.value
    const source: NewCardSource = {
      ...{ subject, object: `${entry.kind}.${entry.name}`, key: row.key },
      ...(scope === undefined ? {} : { scope }),
    }
    return entry.basisOf.flatMap((id) => {
      const target = byId.get(id)
      return target === undefined
        ? []
        : [
            {
              object: `${target.kind}.${target.name}`,
              entry: target,
              scope: scopeFrom(target, entry, scope),
              options: { source },
            },
          ]
    })
  }, [entry, row, subject, byId])
  const offers = useCreateOffers(targets)
  return targets.flatMap(({ entry: target }, i) => {
    const offer = offers[i]
    return offer === undefined
      ? []
      : [
          {
            ...offer,
            id: target.id,
            title: `${message("action.create")}: ${titleOf(target)}`,
          },
        ]
  })
}

/** Over the form: the record it is filled from, with the way to it. */
export function SourceLine({
  source,
}: {
  source: Pick<NewCardSource, "object" | "key">
}): ReactElement {
  const { object, key } = source
  const { message } = useTexts()
  const navigation = useNavigation()
  const kind = useSingularTitles()(useCatalogEntry(object))
  const title = useRecordTitles([{ object, keys: [key] }])(object, key)
  // Недоступне й ще не прочитане — без назви: про запис відомо лише його вид.
  return createElement(
    "p",
    { "data-region": "card-source", className: "simetra-card__scope" },
    createElement(
      "span",
      { className: "simetra-card__server-label" },
      message("card.basedOn")
    ),
    " ",
    title.state === "named"
      ? createElement(
          "button",
          {
            type: "button",
            className: "simetra-card__source",
            "data-action": "source",
            onClick: () => navigation.openCard(object, key),
          },
          `${kind} ${title.text}`
        )
      : kind
  )
}
