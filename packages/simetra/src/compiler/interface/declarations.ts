import { KIND_REGISTRY, type KindDefinition } from "simetra/model"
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
