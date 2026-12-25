import { z } from "zod"
import { buildClientCatalog, buildRuntimeCatalog } from "simetra/compiler"
import {
  DOCUMENT_BODY_SCHEMAS,
  type CatalogEntry,
  type ClientCatalog,
  type DocumentBody,
  type DocumentBodySchemas,
  type DocumentKind,
} from "simetra/model"
import {
  VARIANTS,
  VARIANTS_FILE,
  VARIANTS_ID,
  personalVariants,
} from "../../../compiler/__tests__/fixtures/personal-variants"
import {
  ROLE_FILE,
  compileRights,
  grant,
  withRoles,
} from "../../../compiler/__tests__/fixtures/rights"

/**
 * Спільне для тестів порту особистих документів: запис об'єкта зі справжнього
 * компілятора й вид тіла `note`, якого виробничий реєстр не має.
 */

export const OBJECT = `Catalog.${VARIANTS.name}`

/** Реєстр тесту: виробничі види й `note`. */
export const SCHEMAS: DocumentBodySchemas = {
  ...DOCUMENT_BODY_SCHEMAS,
  note: {
    1: z.strictObject({
      kind: z.literal("note"),
      format: z.literal(1),
      text: z.string(),
    }),
  },
}

// Тип видів береться з виробничого реєстру, а вид тесту в ньому не значиться.
export const NOTE = "note" as DocumentKind
export const note = (text: string, extra: Record<string, unknown> = {}) =>
  ({ kind: "note", format: 1, text, ...extra }) as unknown as DocumentBody

/** Клієнтський каталог застосунку, що має об'єкт особистих документів. */
export async function documentsCatalog(): Promise<ClientCatalog> {
  const result = await compileRights(
    withRoles({
      [VARIANTS_FILE]: personalVariants(),
      [ROLE_FILE("Everyone")]: {
        grants: [
          grant(
            [VARIANTS],
            ["read", "create", "update", "markDeletion"],
            "own"
          ),
        ],
      },
    })
  )
  return buildClientCatalog(buildRuntimeCatalog(result.model!), result.model!)
}

export const documentsEntry = (catalog: ClientCatalog): CatalogEntry =>
  catalog.objects.find((o) => o.id === VARIANTS_ID)!
