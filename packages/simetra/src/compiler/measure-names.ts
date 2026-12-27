import type { AttributeCase } from "simetra/model"
import type { ResourceMeasure } from "./contracts"

/** Міри ресурсу в `balanceAndTurnovers`, у порядку колонок результату. */
export const MEASURES = ["opening", "receipt", "expense", "closing"] as const

/**
 * Логічне ім'я міри, чия колонка має власне ім'я (`source.ownName` контракту;
 * `docs/architecture/registers.md`
 * «Каталог рантайму»): ім'я ресурсу й міра в стилі реквізитів проєкту —
 * `quantityOpening` чи `quantity_opening`. Одна функція для каталогу й
 * діагностики збігу імен, щоб вони не розійшлися.
 */
export function measureLogicalName(
  resource: string,
  measure: ResourceMeasure,
  style: AttributeCase
): string {
  return style === "snake_case"
    ? `${resource}_${measure}`
    : `${resource}${measure.charAt(0).toUpperCase()}${measure.slice(1)}`
}
