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
  type CardDraftState,
  type CardWriteError,
  type DraftActions,
  type DraftAttempt,
  type DraftEdit,
  type DraftFacts,
  type DraftStore,
  type DraftView,
  type DraftWrite,
  type ShownRow,
} from "./draft"
