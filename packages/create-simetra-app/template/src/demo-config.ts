// Усе, що шаблон знає про демо-об'єкти `Client` і `Country`. Код хоста читає
// лише цей файл; `scripts/strip-demo.mjs` замінює його порожньою формою разом
// із видаленням демо-метаданих, маршрутів і seed.

/** Рд19: стратегія резидентності за об'єктом; решта об'єктів — вікном. */
export const RESIDENCY: Readonly<Record<string, "full" | "window">> = {
  "Catalog.Country": "full",
  "Catalog.Client": "window",
}

/** Куди йде користувач після входу. */
export const HOME_PATH: string = "/clients"

/** Посилання шапки. */
export const NAV_LINKS: readonly { to: string; label: string }[] = [
  { to: "/clients", label: "Clients" },
  { to: "/countries", label: "Countries" },
]
