import { z } from "zod"
import {
  catalogAdoptedFactsSchema,
  catalogEntryRegisterSchema,
  catalogEntrySchema,
  catalogRightsSetSchema,
  catalogRoleSchema,
  registerIssues,
} from "./catalog"
import { catalogEntryReportSchema, reportIssues } from "./catalog-report"
import { interfaceCatalogSchema } from "./interface-catalog"
import { interfaceLocaleSchema } from "../schemas/interface-locale"
import { localizedStringSchema } from "../schemas/localized-string"

/**
 * The client catalog (`client-catalog.json`): the shared part of each runtime
 * catalog entry, without what only the server core needs (`docs/architecture/client-data.md` «Клієнтський каталог»).
 */
export const clientCatalogSchema = z
  .strictObject({
    format: z.literal(1),
    snapshotHash: z.string(),
    /** Мова сортування бази: нею рядки порівнює обчислювач фільтра. */
    sortLanguage: z.string(),
    /** IANA-пояс проєкту: той, у якому сервер рахує день і місяць моменту. */
    timezone: z.string(),
    /** Мова інтерфейсу застосунку: одна на всіх людей, у сервера й браузера та сама. */
    defaultLocale: interfaceLocaleSchema,
    /** Назва застосунку для людини: нею закінчується назва вкладки браузера. */
    application: z.strictObject({
      name: z.string(),
      title: localizedStringSchema.optional(),
    }),
    /** Проєкт має функції прав: без прапорця клієнт не шле `rights` (`docs/architecture/client-data.md` «Кеш прав клієнта»). */
    rightsSnapshot: z.literal(true).optional(),
    /** Є вид скоупу із запрошеннями: клієнт показує видачу й прийняття. */
    invitations: z.literal(true).optional(),
    /**
     * Факти прийнятих джерел свіжіють за інтервалом
     * (`docs/architecture/realtime.md` «Сигнали прав»).
     */
    adoptedFacts: catalogAdoptedFactsSchema.optional(),
    roles: z.array(catalogRoleSchema).optional(),
    rightsSets: z.array(catalogRightsSetSchema).optional(),
    /** Регістри, що читаються з каталогу: спільна частина запису (без імен функцій). */
    registers: z.array(catalogEntryRegisterSchema).optional(),
    reports: z.array(catalogEntryReportSchema).optional(),
    objects: z.array(catalogEntrySchema),
    /**
     * The presentation data (forms, commands, subsystems). The compiler writes
     * it as soon as the catalog has an object; the data runtime does not read
     * it and starts without it.
     */
    interface: interfaceCatalogSchema.optional(),
  })
  .superRefine((catalog, ctx) => {
    // Клієнт мапить `creatorMember` записом довідника членства з цього ж
    // каталогу: без нього мапінг не мав би, за чим іти.
    registerIssues(catalog.registers ?? [], catalog.objects, ctx, ["registers"])
    reportIssues(
      catalog.reports ?? [],
      catalog.registers ?? [],
      catalog.objects,
      ctx
    )
    const ids = new Set(catalog.objects.map((o) => o.id))
    catalog.objects.forEach((object, index) => {
      // Колонка скоупу без поля: клієнт не мав би, з якого поля читати скоуп
      // рядка. Ключ — теж допустима колонка скоупу (скоуп-корінь).
      if (
        object.scopeColumn !== undefined &&
        object.scopeColumn !== object.key &&
        !object.attributes.some((a) => a.column === object.scopeColumn)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["objects", index, "scopeColumn"],
          message:
            "scopeColumn is neither the key nor a column of an attribute",
        })
      }
      if (
        object.creatorMembership !== undefined &&
        !ids.has(object.creatorMembership)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["objects", index, "creatorMembership"],
          message: "creatorMembership is not an object of this catalog",
        })
      }
    })
  })

export type ClientCatalog = z.infer<typeof clientCatalogSchema>
