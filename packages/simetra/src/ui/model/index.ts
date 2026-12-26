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
export type { PostingColumns } from "./posting"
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
  fieldKind,
  numberText,
  parseNumber,
  shortClock,
  valueText,
  withoutGroups,
  zonedTimeOf,
  type FieldKind,
  type ValueAttribute,
  type ValueText,
  type ValueTextOptions,
} from "./value-text"
export {
  createFormController,
  type FormAction,
  type FormAnswer,
  type FormBase,
  type FormChange,
  type FormController,
  type FormFieldChange,
  type FormLineChange,
  type FormReader,
  type FormSection,
  type FormStage,
  type FormState,
  type FormWriter,
  type LeftOut,
  type LinesBlock,
  type ServerLines,
} from "./form-controller"
export type {
  NewRecordContent,
  NewRecordPorts,
  NewRecordTarget,
  NewRecordWriter,
} from "./new-record"
export type {
  CardDraftState,
  CardWriteError,
  DraftBase,
  DraftLine,
} from "./draft"
// Сама `compareLines` лишається внутрішньою: відмінності вже несе стан форми.
export type {
  Line,
  LineChange,
  LineFieldChange,
  LinesComparison,
} from "./lines"
