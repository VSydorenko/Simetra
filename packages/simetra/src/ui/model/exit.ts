import type { MutationStatus, RowMutation } from "simetra/data"
import { mutationState, type DraftFacts, type DraftView } from "./draft-view"

/**
 * What leaving a record would lose: `nothing`; `saving` — a write in flight
 * carries every edit; `unsaved` — edits no write in flight carries, or a
 * write refused, in conflict or of unknown fate.
 */
export type ExitRisk = "nothing" | "saving" | "unsaved"

/** How the user leaves: a move inside the application, or the tab closes. */
export type ExitKind = "inApp" | "unload"

/** `wait` — stop the exit until the risk changes; `ask` — the user decides. */
export type ExitAnswer = "leave" | "wait" | "ask"

/** What {@link atRisk} judges: the draft and both mutations a card may show. */
export interface ExitFacts extends Pick<DraftFacts, "own" | "row"> {
  readonly draft: Pick<DraftView, "state" | "unsent">
  /** `false` — the own attempt carried no entered value, so its refusal loses none. */
  readonly carries?: boolean
}

function mutationRisk(
  mutation: MutationStatus | RowMutation | undefined
): ExitRisk {
  const state = mutationState(mutation)
  if (state === "idle") return "nothing"
  return state === "saving" ? "saving" : "unsaved"
}

/** What leaving the record now would lose. Names no value of the row. */
export function atRisk({
  draft,
  own,
  row,
  carries = true,
}: ExitFacts): ExitRisk {
  // Скинута чернетка: повертатися нема до чого.
  if (draft.state === "purged") return "nothing"
  // Мутація рядка рахується й поруч із правками, хоча картка її тоді не
  // показує: відмова журналу — теж незбережена робота (#807).
  const onRow =
    row !== undefined && "mutation" in row ? row.mutation : undefined
  // Відмова дії без правок нічого введеного не тримає; рядок показує ту саму
  // спробу. Невідомий наслідок питає далі: людина ще не знає, що сталося.
  const empty = (mutation: MutationStatus | RowMutation | undefined) =>
    !carries &&
    own !== undefined &&
    mutation?.id === own.id &&
    ["failed", "conflict"].includes(mutationState(mutation))
  const risks = [own, onRow].map((mutation) =>
    empty(mutation) ? "nothing" : mutationRisk(mutation)
  )
  if (draft.unsent || risks.includes("unsaved")) return "unsaved"
  return risks.includes("saving") ? "saving" : "nothing"
}

// Закрита таблиця: нова загроза чи новий вихід без клітинки не компілюється.
const ANSWERS = {
  nothing: { inApp: "leave", unload: "leave" },
  // Вкладка чекати не вміє: вона питає й під час збереження.
  saving: { inApp: "wait", unload: "ask" },
  unsaved: { inApp: "ask", unload: "ask" },
} as const satisfies Record<ExitRisk, Record<ExitKind, ExitAnswer>>

/** Whether the record may be left now. */
export function exitAnswer(risk: ExitRisk, exit: ExitKind): ExitAnswer {
  return ANSWERS[risk][exit]
}
