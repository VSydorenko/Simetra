import type { CatalogModel } from "simetra/model"
import { deferredColumns } from "../apply/deferred"
import { desiredForApply } from "../apply/desired"
import type { ApplyDatabase } from "../apply/port"
import { readShadowEnvironment } from "../apply/shadow-environment"
import { readApplyState } from "../apply/state"
import type { EngineDiagnostic, SchemaEngine, ShadowOptions } from "../engine"
import { dedupe } from "../engine/desired"
import { keptModel } from "./generate"

export interface FolderReference {
  /** Каталог тіні з бажаним станом теки; `undefined` — теки немає чи тінь не вдалася. */
  catalog: CatalogModel | undefined
  /**
   * Діагностики межі теки, тіні (зокрема попередження прибирання) і її
   * extract — як у `diff`; відмова середовища чи збій тіні тут пояснюють, чому
   * еталона немає.
   */
  diagnostics: EngineDiagnostic[]
}

/**
 * Еталон наявної теки для `reverseGenerate` (`reference`) у формі каталогу:
 * бажаний стан теки, що компілюється, — той самий, що в `diff` і
 * застосування, — завантажується в одну тінь поруч із ціллю, і тінь
 * читається тим самим extract у межі теки. Тож згенеровані одиниці теки
 * порівнюються з каталогом цілі каталогом, без другого словника форм.
 * Середовище тіні (функції зовнішніх тригерів провайдера) читається з цілі,
 * як у `diff`. Тека без файлів поза генератором чи така, що не
 * компілюється, еталона не дає й тіні не будує.
 */
export async function folderReference(
  engine: SchemaEngine,
  reader: ApplyDatabase,
  o: Omit<ShadowOptions, "environment">,
  existing: ReadonlyMap<string, string>
): Promise<FolderReference> {
  const kept = await keptModel(existing)
  if (kept === undefined) return { catalog: undefined, diagnostics: [] }
  const state = await reader.transaction(o.target, "rollback", readApplyState)
  if (state.status === "corrupt")
    return { catalog: undefined, diagnostics: [state.diagnostic] }
  // Відкладені колонки цілі — частина еталона: інакше `introspect` описав би їх
  const desired = await desiredForApply(
    kept,
    deferredColumns(state, kept, undefined)
  )
  const seeds = await reader.transaction(o.target, "rollback", (tx) =>
    readShadowEnvironment(tx, desired.scope)
  )
  if (!seeds.ok) return { catalog: undefined, diagnostics: seeds.diagnostics }
  const outcome = await engine.withDesiredShadow(
    { ...o, environment: seeds.statements },
    desired.sql,
    desired.scope,
    (shadow) => engine.extract(shadow, desired.scope)
  )
  if (outcome.status === "shadow-failed")
    return {
      catalog: undefined,
      diagnostics: dedupe([...desired.diagnostics, ...outcome.diagnostics]),
    }
  // Ті самі три джерела, що й у звірці (`compareWithDesired`): попередження
  // тіні чи її extract, загублене тут, `introspect` не показав би
  return {
    catalog: outcome.value.model,
    diagnostics: dedupe([
      ...desired.diagnostics,
      ...outcome.diagnostics,
      ...outcome.value.diagnostics,
    ]),
  }
}
