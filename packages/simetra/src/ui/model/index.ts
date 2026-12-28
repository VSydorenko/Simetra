/**
 * Form modules of the interface tier without React: the hosts take them only
 * through `simetra/ui/model`.
 */
export { en, uk, type MessageKey } from "./messages"
export {
  applicationReason,
  consequenceText,
  errorCodeOf,
  isTabularTooLarge,
  offersReadRetry,
  type ConsequenceText,
} from "./outcomes"
export type { MarkingColumns, PostingColumns } from "./posting"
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
  formLayout,
  isRelated,
  type FormLayout,
  type FormNode,
  type FormTab,
  type RelatedElement,
  type RelatedListNode,
  type RelatedNode,
  type ReportNode,
} from "./form-layout"
export {
  resolveText,
  localizedText,
  resolveTitle,
  type TextOptions,
  type Translate,
} from "./text"
export {
  dateInputText,
  dayOfInput,
  readDateInput,
  clockToEdit,
  withClock,
  withDay,
  type DateReading,
} from "./date-input"
export {
  fieldKind,
  momentPeriodText,
  numberText,
  parseNumber,
  periodText,
  shortClock,
  valueText,
  withoutGroups,
  zonedTimeOf,
  type FieldKind,
  type PeriodStep,
  type RegisterStep,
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
  type FormContent,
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
  type LinesChoice,
  type LinesSide,
  type ServerLines,
} from "./form-controller"
export type { FillAsk, FillError, FillPorts, FormFill } from "./form-fill"
export {
  rowWriter,
  type NewRecordPorts,
  type NewRecordTarget,
  type NewRecordWriter,
} from "./new-record"
export {
  defineObjectForm,
  type FormDraft,
  type FormDraftLine,
  type FormEdit,
  type ObjectForm,
  type ObjectForms,
} from "./object-form"
export { loadObjectForm, objectFormChange } from "./object-form-load"
export {
  refusalPlaces,
  refusalReasons,
  type RefusalPlace,
  type RefusalRegister,
  type RefusalTarget,
} from "./refusal-places"
export {
  createRecordForm,
  type RecordAction,
  type RecordBlock,
  type RecordFormController,
  type RecordFormPorts,
  type RecordFormState,
  type RecordRights,
  type RecordTarget,
  type RecordView,
} from "./record-form"
export type { CardWriteError, DraftBase, DraftLine } from "./draft"
export type { CardDraftState, OpenReason, ReasonPlace } from "./draft-view"
export { lineTotals, type LineTotal, type NoTotalReason } from "./line-totals"
// Сама `compareLines` лишається внутрішньою: відмінності вже несе стан форми.
export {
  linesInOrder,
  type Line,
  type LineChange,
  type LineFieldChange,
  type LinesComparison,
} from "./lines"
