import type { CompiledModel, SourceObject } from "simetra/compiler"
import { agentWriteRefusal } from "simetra/server"
import {
  type Batch,
  type CommandError,
  type MetadataRef,
  type RuntimeCatalog,
} from "simetra/model"

/** `reason` відмови модуля: за нею зведення інструмента каже, що робити. */
export const OBJECT_MODULE = "object-module"

/**
 * Чиста відмова модуля до першого з'єднання: designer модулів не завантажує,
 * тож хуки об'єкта мовчки не спрацювали б. Перевіряється весь пакет (він —
 * одна транзакція: дозволена перша фаза не робить дозволеною решту) і першою,
 * до запобіжника запису прав каталогу T3 (`agentWriteRefusal`), який лишається
 * власністю T3. Невідомий об'єкт пропускається — його відхилить схема
 * каталогу T3 (`command.invalid`), і політика не дублює її текст.
 *
 * `markDeletion` пише й підлеглі рядки, тож судиться кожен довідник замикання:
 * відмова називає перший з модулем, а не довідник операції.
 */
export function dataModuleRefusal(
  model: CompiledModel,
  catalog: RuntimeCatalog,
  batch: Batch
): CommandError | undefined {
  const hasModule = (x: SourceObject) =>
    model.moduleFiles.some((m) => m.ownerObjectId === x.id)
  /** Підлеглі довідники з контракту ядра — того самого, що будує перелік цілей. */
  const subordinatesOf = (id: string): readonly SourceObject[] => {
    const contract = model.catalogCommands.find((c) => c.objectId === id)
    if (contract?.functions.markTargets === undefined) return []
    return (contract.marking?.closure ?? []).flatMap((member) =>
      model.objects.filter((x) => x.id === member)
    )
  }
  const moduleRefusal = (object: MetadataRef): CommandError => ({
    code: "command.invalid",
    reason: OBJECT_MODULE,
    object,
  })
  for (const op of batch) {
    const object = model.objects.find(
      (x) => x.kind === op.object.kind && x.name === op.object.name
    )
    if (object === undefined) continue
    if (hasModule(object)) return moduleRefusal(op.object)
    if (op.action === "markDeletion") {
      const subordinate = subordinatesOf(object.id).find(hasModule)
      if (subordinate !== undefined) {
        return moduleRefusal({ kind: subordinate.kind, name: subordinate.name })
      }
    }
    // Ядро кореня з творцем (`rootCreator`) вставляє й рядок членства творця:
    // хуки довідника членства без модуля так само не спрацювали б. Довідник
    // називає `create` об'єкта в каталозі рантайму
    // (`docs/architecture/designer.md` «Правила безпеки»)
    const membershipId =
      op.action === "create"
        ? catalog.objects.find((x) => x.id === object.id)?.operations?.create
            ?.root?.membership
        : undefined
    const membership =
      membershipId === undefined
        ? undefined
        : model.objects.find((x) => x.id === membershipId)
    if (membership !== undefined && hasModule(membership))
      return moduleRefusal({ kind: membership.kind, name: membership.name })
  }
  return undefined
}

/**
 * Відмова політики даних для пакета: `command` — чиста відмова модуля
 * (`data.error`), `rights` — відмова запобіжника прав T3 (відмова інструмента).
 */
export type DataPolicyRefusal =
  | { kind: "command"; error: CommandError }
  | ({ kind: "rights" } & NonNullable<ReturnType<typeof agentWriteRefusal>>)

/**
 * Єдина склейка порядку політики (Р-F3-13): відмова модуля на весь пакет —
 * першою, далі запобіжник запису прав каталогу T3. Порядок видно споживачеві:
 * пакет, який порушує обидва правила, дістає відмову модуля, бо прапорець
 * прав її не знімає.
 */
export function dataPolicyRefusal(
  model: CompiledModel,
  catalog: RuntimeCatalog,
  batch: Batch,
  options: { rightsWrite: boolean }
): DataPolicyRefusal | undefined {
  const error = dataModuleRefusal(model, catalog, batch)
  if (error !== undefined) return { kind: "command", error }
  const rights = agentWriteRefusal(catalog, batch, options)
  return rights === undefined ? undefined : { kind: "rights", ...rights }
}
