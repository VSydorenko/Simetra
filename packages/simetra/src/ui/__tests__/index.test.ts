import ts from "typescript"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

/** The names an entry file exports; types are seen only by the type checker. */
function exportedNames(path: string): string[] {
  const file = fileURLToPath(new URL(path, import.meta.url))
  const program = ts.createProgram([file], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noLib: true,
    types: [],
  })
  const checker = program.getTypeChecker()
  const entry = checker.getSymbolAtLocation(program.getSourceFile(file)!)!
  return checker
    .getExportsOfModule(entry)
    .map((symbol) => symbol.name)
    .sort()
}

// Перелік навмисно повний: зайве ім'я — нова публічна обіцянка пакета, яку
// застосунки візьмуть у роботу. Примітивів тут рівно три (ADR-0196). Імена бере
// перевіряльник типів, бо типи — теж частина обіцянки, а в модулі їх не видно.
it("simetra/ui exports exactly the public names, types included", () => {
  expect(exportedNames("../index.ts")).toEqual([
    "Button",
    "ButtonProps",
    "CardHost",
    "CardHostProps",
    "CatalogProvider",
    "CopyCodeButton",
    "DefaultVariant",
    "DefaultVariantChoice",
    "DefaultVariantProps",
    "ExitBy",
    "ExitGuard",
    "ExitQuestion",
    "ExitQuestionInput",
    "FieldColumn",
    "FieldEditor",
    "FieldEditorProps",
    "FieldView",
    "FieldViewProps",
    "InterfaceCode",
    "InterfaceCodeImport",
    "InterfaceCodeNames",
    "InterfaceCodeRegistrations",
    "ListHost",
    "ListHostProps",
    "ListSearch",
    "LiveUpdatesNotice",
    "MessagesProvider",
    "MissingReason",
    "NavigationAdapter",
    "NavigationProvider",
    "NewCardHost",
    "NewCardHostProps",
    "Notice",
    "NoticeProps",
    "PeriodPicker",
    "PeriodPickerProps",
    "RefusalText",
    "ResultCell",
    "ResultColumn",
    "ResultPaging",
    "ResultTable",
    "ResultTableProps",
    "ResultTableRow",
    "ResultTableState",
    "ResultTarget",
    "SelectedScope",
    "SelectedScopeProvider",
    "SettingsBodyBase",
    "SettingsDocument",
    "SettingsDocumentActions",
    "SettingsDocumentBase",
    "SettingsDocumentList",
    "SettingsDocumentResult",
    "SettingsDocuments",
    "SettingsDocumentsProps",
    "TextField",
    "TextFieldProps",
    "UnreadableText",
    "VirtualList",
    "VirtualListProps",
    "VirtualListRow",
    "cardFields",
    "cardQuery",
    "defineInterfaceCode",
    "headerColumns",
    "isEditableType",
    "listQuery",
    "refPresentation",
    "useCatalogEntry",
    "useExitQuestion",
    "useNavigation",
    "useSettingsDocument",
    "useSettingsDocumentActions",
  ])
})

// Власний екран застосунку будує форму лише з цього входу: ім'я, якого тут
// бракує, він інакше виводив би з полів стану.
it("simetra/ui/model exports exactly the public names, types included", () => {
  expect(exportedNames("../model/index.ts")).toEqual([
    "CardDraftState",
    "CardWriteError",
    "ConsequenceText",
    "DraftBase",
    "DraftLine",
    "ExitAnswer",
    "ExitFacts",
    "ExitKind",
    "ExitRisk",
    "FormAction",
    "FormAnswer",
    "FormBase",
    "FormChange",
    "FormController",
    "FormFieldChange",
    "FormLineChange",
    "FormReader",
    "FormSection",
    "FormStage",
    "FormState",
    "FormWriter",
    "LeftOut",
    "Line",
    "LineChange",
    "LineFieldChange",
    "LinesBlock",
    "LinesComparison",
    "MessageKey",
    "NewRecordContent",
    "NewRecordPorts",
    "NewRecordTarget",
    "NewRecordWriter",
    "PostingColumns",
    "ServerLines",
    "ShowFacts",
    "ShownRow",
    "TextOptions",
    "Translate",
    "atRisk",
    "consequenceText",
    "createFormController",
    "draftOwner",
    "en",
    "errorCodeOf",
    "exitAnswer",
    "isTabularTooLarge",
    "offersReadRetry",
    "resolveText",
    "resolveTitle",
    "uk",
  ])
})
