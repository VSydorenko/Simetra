import type { MetadataRef } from "simetra/model"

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

/** Посилання шапки; підпис — назва об'єкта мовою застосунку. */
export const NAV_LINKS: readonly { to: string; object: MetadataRef }[] = [
  { to: "/clients", object: { kind: "Catalog", name: "Client" } },
  { to: "/contracts", object: { kind: "Catalog", name: "Contract" } },
  { to: "/countries", object: { kind: "Catalog", name: "Country" } },
  { to: "/products", object: { kind: "Catalog", name: "Product" } },
  { to: "/goods-receipts", object: { kind: "Document", name: "GoodsReceipt" } },
  { to: "/goods-issues", object: { kind: "Document", name: "GoodsIssue" } },
]
