import {
  Book,
  FileText,
  Globe,
  Package,
  PackageMinus,
  PackagePlus,
  Users,
} from "lucide-react"
import type { FrameOptions } from "simetra/shell"
import type { InterfaceCodeNames } from "../generated/interface-names"

// Усе, що шаблон знає про демо-об'єкти (`Client`, `Contract`, `Country`, приклад «Склад»)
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

/** Меню рамки: підсистема з розділами й компонент кожної іконки об'єктів. */
export const FRAME: FrameOptions<InterfaceCodeNames> = {
  menu: "Main",
  icons: {
    book: Book,
    "file-text": FileText,
    globe: Globe,
    package: Package,
    "package-minus": PackageMinus,
    "package-plus": PackagePlus,
    users: Users,
  },
}
