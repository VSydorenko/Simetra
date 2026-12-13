import type { AttributeCase } from "simetra/model"

/** Міри ресурсу в `balanceAndTurnovers`, у порядку колонок результату. */
export const MEASURES = ["opening", "receipt", "expense", "closing"] as const

/**
 * Логічне ім'я міри `balanceAndTurnovers` (Р-К5b-6): ім'я ресурсу й міра в
 * стилі реквізитів проєкту — `quantityOpening` чи `quantity_opening`. Одна
 * функція для каталогу й діагностики збігу імен, щоб вони не розійшлися.
 */
export function measureLogicalName(
  resource: string,
  measure: (typeof MEASURES)[number],
  style: AttributeCase
): string {
  return style === "snake_case"
    ? `${resource}_${measure}`
    : `${resource}${measure.charAt(0).toUpperCase()}${measure.slice(1)}`
}
