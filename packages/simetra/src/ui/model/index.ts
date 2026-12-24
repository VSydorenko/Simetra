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
export { draftOwner, type ShowFacts, type ShownRow } from "./basis"
export {
  atRisk,
  exitAnswer,
  type ExitAnswer,
  type ExitFacts,
  type ExitKind,
  type ExitRisk,
} from "./exit"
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
  type DraftBase,
  type DraftActions,
  type DraftEdit,
  type DraftFacts,
  type DraftStore,
  type DraftView,
  type DraftWrite,
} from "./draft"
