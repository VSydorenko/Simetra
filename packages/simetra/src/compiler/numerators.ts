import {
  KIND_REGISTRY,
  type EffectiveNumbering,
  type MetadataKind,
} from "simetra/model"
import type { ParsedObject } from "./stages/files"
import type { ResolvedReference } from "./stages/identity"

/** Ефективний нумератор за id об'єкта; об'єкт без нумерації в карті відсутній. */
export type EffectiveNumberings = ReadonlyMap<string, EffectiveNumbering>

/**
 * Ефективний нумератор одного об'єкта (`docs/architecture/numbering.md`
 * «Нумератор і призначення»): власний — налаштування самого об'єкта (ключ —
 * його id), спільний — переданий `Numerator`. `undefined` — нумерації немає, чи
 * спільний нумератор не розв'язано (причину вже назвала стадія 2 чи 4).
 */
export function resolveNumbering(
  kind: MetadataKind,
  data: unknown,
  id: string,
  numerator: Pick<ParsedObject, "kind" | "id" | "data"> | undefined
): EffectiveNumbering | undefined {
  const assignment = KIND_REGISTRY[kind].numbering?.(data)
  if (assignment === undefined || assignment.form === "none") return undefined
  if (assignment.form === "own") {
    return { ...assignment.settings, numeratorId: id }
  }
  // Нумератор — факт реєстру видів, а не ім'я виду.
  const settings =
    numerator === undefined
      ? undefined
      : KIND_REGISTRY[numerator.kind].numeratorSettings?.(numerator.data)
  if (settings === undefined || numerator?.id === undefined) return undefined
  return { ...settings, numeratorId: numerator.id }
}

/**
 * Карта «id об'єкта → ефективний нумератор»: спільний нумератор — об'єкт,
 * якого стадія посилань розв'язала за id посилання, а не за іменем. Будується
 * один раз до моделі й іде в `buildModel` та пізніші виклики; об'єкт без id в
 * карту не потрапляє.
 */
export function effectiveNumberings(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[]
): EffectiveNumberings {
  const byId = new Map(
    objects.flatMap((o) => (o.id === undefined ? [] : [[o.id, o] as const]))
  )
  const targets = new Map(
    references
      .filter((r) => r.role === "object.numerator")
      .map((r) => [r.from.objectId, r.to.id] as const)
  )
  const result = new Map<string, EffectiveNumbering>()
  for (const object of objects) {
    if (object.id === undefined) continue
    const target = targets.get(object.id)
    const effective = resolveNumbering(
      object.kind,
      object.data,
      object.id,
      target === undefined ? undefined : byId.get(target)
    )
    if (effective !== undefined) result.set(object.id, effective)
  }
  return result
}
