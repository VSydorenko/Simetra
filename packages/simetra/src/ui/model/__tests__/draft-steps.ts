import {
  draftView,
  freshDraft,
  reduceDraft,
  type DraftEvent,
  type DraftFacts,
} from "../draft"

/** A draft that takes its transitions one by one: the pure module, no rules here. */
export function draftSteps() {
  let draft = freshDraft(0)
  return {
    now: () => draft,
    apply(event: DraftEvent) {
      draft = reduceDraft(draft, event)
    },
    view: (facts: DraftFacts) => draftView(draft, facts),
  }
}
export type DraftSteps = ReturnType<typeof draftSteps>
