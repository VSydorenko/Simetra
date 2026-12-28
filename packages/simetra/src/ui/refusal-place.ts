import type { CatalogEntry } from "simetra/model"
import {
  consequenceText,
  refusalPlaces,
  type CardWriteError,
  type RefusalPlace,
} from "simetra/ui/model"
import { useTexts } from "./messages"

/**
 * The words of a place of an object: a field of the header, or the section, the
 * line and the field of it. `undefined` — it names none the user knows.
 */
export function usePlaceWords(): (
  entry: CatalogEntry,
  place: RefusalPlace
) => string | undefined {
  const { message, title } = useTexts()
  return (entry, place) => {
    const object = `${entry.kind}.${entry.name}`
    const section = entry.tabularSections.find((s) => s.name === place.section)
    const path =
      section === undefined
        ? `catalog.${object}`
        : `catalog.${object}.${section.name}`
    const attribute = (section ?? entry).attributes.find(
      (a) => a.name === place.field
    )
    const words = [
      ...(section === undefined
        ? []
        : [
            title(path, section.title, section.name),
            // Номер рядка в шляху — від нуля, людина лічить від одного.
            ...(place.line === undefined
              ? []
              : [`${message("lines.line")} ${place.line + 1}`]),
          ]),
      ...(attribute === undefined
        ? []
        : [
            title(`${path}.${attribute.name}`, attribute.title, attribute.name),
          ]),
    ]
    return words.length === 0 ? undefined : words.join(", ")
  }
}

/** Every place a refusal names, in words; `undefined` — none the user knows. */
export function useRefusalPlace(
  entry: CatalogEntry,
  error: CardWriteError | undefined
): string | undefined {
  const wordsOf = usePlaceWords()
  const words = refusalPlaces(error, entry).flatMap(
    (place) => wordsOf(entry, place) ?? []
  )
  return words.length === 0 ? undefined : words.join("; ")
}

/**
 * The refusal as it is told where no field or section is named: «Fill in this
 * field» would say nothing there, so the text of the code stands instead.
 */
export const toldWithoutPlace = <
  E extends Parameters<typeof consequenceText>[0],
>(
  refusal: E
): E =>
  consequenceText(refusal).key !== "outcome.fillIn"
    ? refusal
    : refusal.code === "command.constraint"
      ? { ...refusal, kind: undefined }
      : { ...refusal, reason: undefined }
