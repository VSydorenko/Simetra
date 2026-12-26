import {
  KIND_REGISTRY,
  type KindDefinition,
  type Presentation,
} from "simetra/model"
import type { SourceObject } from "../compile"

/**
 * Декларації інтерфейсу одного факту реєстру (`interfaceDeclaration`) у
 * порядку моделі.
 */
export function interfaceDeclarationsOf(
  objects: readonly SourceObject[],
  which: NonNullable<KindDefinition["interfaceDeclaration"]>
): SourceObject[] {
  return objects.filter(
    (object) => KIND_REGISTRY[object.kind].interfaceDeclaration === which
  )
}

/** Іконка об'єкта каталогу: оголошена, інакше — іконка виду з реєстру. */
export function objectIcon({ kind, name, data }: SourceObject): string {
  const icon =
    (data as { presentation?: Presentation }).presentation?.icon ??
    KIND_REGISTRY[kind].defaultIcon
  if (icon === undefined) throw new Error(`internal: no icon for ${name}`)
  return icon
}
