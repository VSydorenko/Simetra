import type { CompiledModel } from "simetra/compiler"
import type { EngineDiagnostic } from "../engine"
import { applyDiagnostic } from "./diagnostic"
import type { ApplyTransaction } from "./port"
import { LEDGER } from "./state"

/** Об'єкт, що тримав мітку виду в якомусь застосованому стані. */
export interface LabelHolder {
  label: string
  id: string
  kind: string
  name: string
}

/** Мітки виду бажаної моделі: поле файлу об'єкта, без розгалуження за видом. */
function labelled(model: Pick<CompiledModel, "objects">) {
  return model.objects.flatMap((object) => {
    const { kindLabel } = object.data as { kindLabel?: unknown }
    return typeof kindLabel === "string" ? [{ object, label: kindLabel }] : []
  })
}

/**
 * Хто тримав мітки бажаної моделі за всю історію застосувань: по рядку на пару
 * «мітка + id», найновіший тримач першим. Джерело — ledger, а не marker: marker
 * знає лише останній стан, і об'єкт, видалений раніше, з нього вже зник. Рядок
 * ledger пише лише закомічене застосування, тож репетицій і невдач тут немає.
 * Згортає база: знімків багато, і в процес вони не завантажуються.
 */
export async function readLabelHolders(
  tx: ApplyTransaction,
  model: Pick<CompiledModel, "objects">
): Promise<LabelHolder[]> {
  const [table] = await tx.query<{ exists: boolean }>(
    "SELECT to_regclass($1) IS NOT NULL AS exists",
    [LEDGER]
  )
  if (table?.exists !== true) return []
  return tx.query<LabelHolder & Record<string, unknown>>(
    [
      "SELECT label, id, (array_agg(kind ORDER BY applied DESC))[1] AS kind,",
      "  (array_agg(name ORDER BY applied DESC))[1] AS name",
      "FROM (",
      "  SELECT l.id AS applied, o->'data'->>'kindLabel' AS label,",
      "    o->>'id' AS id, o->>'kind' AS kind, o->>'name' AS name",
      `  FROM ${LEDGER} l, jsonb_path_query(l.snapshot, '$.objects[*]') o`,
      ") held",
      "WHERE label = ANY($1::text[])",
      "GROUP BY label, id",
      "ORDER BY max(applied) DESC, id",
    ].join("\n"),
    [labelled(model).map(({ label }) => label)]
  )
}

/**
 * Повторне вживання мітки виду (спека П2 §3): мітку в історії тримав інший
 * об'єкт, а цей — ніколи. Гранти, дельти ролей, лічильники й пари `_type`
 * лежать у даних під міткою, тож новий об'єкт мовчки перейняв би чужі. Пара
 * «мітка + id», що вже є в історії, — не нова: це той самий об'єкт (зокрема
 * промотований чи повернений) або база, де повтор застосовано до цього
 * правила; їй відмова не дала б виходу, бо мітку не змінити.
 */
export function kindLabelReuse(
  model: Pick<CompiledModel, "objects">,
  holders: readonly LabelHolder[]
): EngineDiagnostic[] {
  return labelled(model).flatMap(({ object, label }) => {
    const held = holders.filter((h) => h.label === label)
    const [previous] = held
    if (previous === undefined || held.some((h) => h.id === object.id))
      return []
    return [
      applyDiagnostic("plan.kind-label-reused", "error", {
        kind: object.kind,
        name: object.name,
        objectId: object.id,
        label,
        previousKind: previous.kind,
        previousName: previous.name,
        previousId: previous.id,
      }),
    ]
  })
}
