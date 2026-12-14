// Точки інструментування (`docs/architecture/host-template.md` «Будова»,
// Дх9): у шаблоні — обробники без дії. Аліас `#instrument` у e2e-збірці
// з'явиться з блоком якості #210; код застосунку тоді не змінюється.

/** Обгортає клієнтський транспорт; без інструментування повертає його як є. */
export function wrapTransport<T>(transport: T): T {
  return transport
}

/** Обгортає порт бази; без інструментування повертає його як є. */
export function wrapDatabase<T>(database: T): T {
  return database
}

/** Бачить підсумкову відповідь Server Function даних; без дії. */
export function onDataResponse(_response: unknown): void {}

/** Кінець гідратації; без дії. */
export function markHydrated(): void {}
