import { clientCatalogSchema } from "simetra/model"
import { simetraApp } from "simetra/shell"
import clientCatalogJson from "../generated/client-catalog.json" with { type: "json" }
import { objectForms } from "../generated/object-forms"
import { REPORT_ITEMS } from "./demo-config"

// Один розбір на модуль: рантайм і хости T5 читають той самий об'єкт (§5),
// тож розбіжності між ними бути не може.
export const clientCatalog = clientCatalogSchema.parse(clientCatalogJson)

export const app = simetraApp(clientCatalog, {
  forms: objectForms,
  // Календар полів дати: окремий шматок, вантажиться з першим натиском.
  calendar: () => import("simetra/ui/calendar"),
  reportItems: REPORT_ITEMS,
})

/** Хеш каталогу клієнта: ним позначено відмови, що не дійшли до сервера. */
export const clientHash: string = clientCatalog.snapshotHash
