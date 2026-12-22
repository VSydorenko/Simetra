/**
 * Form modules of the interface tier without React: the hosts take them only
 * through `simetra/ui/model`.
 */
export { en, uk, type MessageKey } from "./messages"
export {
  consequenceText,
  errorCodeOf,
  isTabularTooLarge,
  offersReadRetry,
  type ConsequenceText,
} from "./outcomes"
export {
  resolveText,
  resolveTitle,
  type TextOptions,
  type Translate,
} from "./text"
export {
  createDraftStore,
  draftValues,
  draftView,
  reduceDraft,
  shownMutation,
  type CardDraftState,
  type CardWriteError,
  type Draft,
  type DraftEvent,
  type DraftFacts,
  type DraftField,
  type DraftStore,
  type DraftView,
  type ShownMutation,
  type ShownRow,
} from "./draft"
