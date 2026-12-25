import { z } from "zod"
import { versionEpochSchema } from "./read"

/**
 * Рядок `rights_mine()` у camelCase (`docs/architecture/client-data.md` «Кеш
 * прав клієнта» «Знімок»). `level` і `extent` — рядки без переліку: новий
 * рівень чи обсяг не валить схему на клієнті.
 */
export const rightsRowSchema = z.strictObject({
  level: z.string(),
  levelId: z.guid().nullable(),
  scope: z.guid().nullable(),
  container: z.guid().nullable(),
  object: z.string(),
  action: z.string(),
  extent: z.string(),
  dimensionId: z.guid().nullable(),
})

export type RightsRow = z.infer<typeof rightsRowSchema>

/**
 * Скільки значень одного виміру несе знімок (ядро даних «Кеш прав клієнта»
 * «Знімок»). Знімок повертається цілим на кожну зміну моїх фактів, тож його
 * розмір має межу; понад неї — перші за порядком, `truncated` і `digest`.
 */
export const RIGHTS_DIMENSION_VALUES_MAX = 1000

/** Рядок `rights_my_scopes()`: мій учасник `member` у скоупі `scope` виду. */
export const rightsMemberSchema = z.strictObject({
  scopeKind: z.string(),
  scope: z.guid(),
  member: z.guid(),
})

/**
 * Мої значення виміру (`rights_dimension_values`), упорядковані. Понад
 * `RIGHTS_DIMENSION_VALUES_MAX` — рівно межа перших значень, `truncated: true`
 * і `digest`: sha-256 (hex) повного впорядкованого набору, значення через
 * кому, тож зміна значення за межею змінює `rightsVersion`.
 */
export const rightsDimensionValuesSchema = z
  .strictObject({
    dimension: z.guid(),
    values: z.array(z.guid()).max(RIGHTS_DIMENSION_VALUES_MAX),
    truncated: z.literal(true).optional(),
    digest: versionEpochSchema.optional(),
  })
  .refine(
    (d) =>
      d.truncated === undefined
        ? d.digest === undefined
        : d.digest !== undefined &&
          d.values.length === RIGHTS_DIMENSION_VALUES_MAX,
    { message: "truncated carries a digest and exactly the cap of values" }
  )

export type RightsDimensionValues = z.infer<typeof rightsDimensionValuesSchema>

/**
 * Рядок `rights_container_held(<мітка>)` з міткою контейнерного об'єкта
 * (спека прав контейнера §1): контейнер, де актор має дієве контейнерне
 * призначення, і скоуп контейнера — `null` у нескоупленого.
 */
export const rightsHeldContainerSchema = z.strictObject({
  object: z.string(),
  container: z.guid(),
  scope: z.guid().nullable(),
})

export type RightsHeldContainer = z.infer<typeof rightsHeldContainerSchema>

/**
 * Знімок прав поточного користувача (ядро даних «Кеш прав клієнта» «Знімок»):
 * лише його факти. Анонім і недійсний користувач — усі масиви порожні, `userId:
 * null`.
 */
export const rightsSnapshotSchema = z.strictObject({
  userId: z.guid().nullable(),
  scopeSets: z.array(
    z.strictObject({ scopeKind: z.string(), scope: z.guid() })
  ),
  rights: z.array(rightsRowSchema),
  members: z.array(rightsMemberSchema),
  heldContainers: z.array(rightsHeldContainerSchema),
  dimensionValues: z.array(rightsDimensionValuesSchema),
})

export type RightsSnapshot = z.infer<typeof rightsSnapshotSchema>

/** `rightsVersion`: sha-256 канонічного JSON знімка, 64 hex. */
export const rightsVersionSchema = versionEpochSchema

/** The value of a `rights` part in wire form. */
export const rightsValueSchema = z.strictObject({
  rightsVersion: rightsVersionSchema,
  snapshot: rightsSnapshotSchema.optional(),
})

export type RightsValue = z.infer<typeof rightsValueSchema>

/**
 * Ім'я функції знімка в схемі `simetra` (ядро даних «Кеш прав клієнта»
 * «Знімок»): T1 її генерує, T3 кличе, а імпортує лише `simetra/model`.
 */
export const RIGHTS_CLIENT_SNAPSHOT_FUNCTION_NAME = "rights_client_snapshot"

/**
 * The function of my scopes in the `simetra` schema
 * (`docs/architecture/rights.md` «Функції прав»): kind, scope and my member. T1
 * generates it, T3 reads it for `workspaces`.
 */
export const RIGHTS_MY_SCOPES_FUNCTION_NAME = "rights_my_scopes"

/**
 * The functions of rights facts a report is judged by
 * (`docs/architecture/rights.md` «Функції прав»): T1 generates them, T3 calls.
 */
export const RIGHTS_MINE_FUNCTION_NAME = "rights_mine"
export const RIGHTS_ANY_FUNCTION_NAME = "rights_any"
export const HAS_RIGHT_FUNCTION_NAME = "has_right"
