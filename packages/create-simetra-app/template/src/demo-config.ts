// Усе, що шаблон знає про демо-об'єкти (`Client`, `Country`, приклад «Склад»)
// поза `server/object-modules.ts`. Код хоста читає лише ці два файли;
// `scripts/strip-demo.mjs` замінює їх порожньою формою разом із видаленням
// демо-метаданих, маршрутів і seed.

/** Стратегія резидентності за об'єктом; решта об'єктів — вікном. */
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
  { to: "/products", label: "Products" },
  { to: "/goods-receipts", label: "Goods receipts" },
  { to: "/goods-issues", label: "Goods issues" },
]
