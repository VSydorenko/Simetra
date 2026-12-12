/**
 * Маркер кінця гідратації (спека «Споживач поза монорепо» §5.5, T6):
 * `<html data-hydrated="true">` ставиться раз, після того як клієнт узяв
 * серверну розмітку під себе. Тест застосунку чекає `html[data-hydrated]`
 * замість таймера; атрибут є й у production-збірці. Корінь застосунку кличе
 * цю функцію в ефекті гідратації.
 */
export function markHydrated(doc: {
  readonly documentElement: {
    setAttribute(name: string, value: string): void
  }
}): void {
  doc.documentElement.setAttribute("data-hydrated", "true")
}
