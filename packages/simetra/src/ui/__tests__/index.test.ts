import ts from "typescript"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url))

// Перелік навмисно повний: зайве ім'я — нова публічна обіцянка пакета, яку
// застосунки візьмуть у роботу. Примітивів тут рівно три (ADR-0196). Імена бере
// перевіряльник типів, бо типи — теж частина обіцянки, а в модулі їх не видно.
it("simetra/ui exports exactly the public names, types included", () => {
  const program = ts.createProgram([ENTRY], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noLib: true,
    types: [],
  })
  const checker = program.getTypeChecker()
  const entry = checker.getSymbolAtLocation(program.getSourceFile(ENTRY)!)!
  expect(
    checker
      .getExportsOfModule(entry)
      .map((symbol) => symbol.name)
      .sort()
  ).toEqual([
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
    "LiveUpdatesNotice",
    "MessagesProvider",
    "NavigationAdapter",
    "NavigationProvider",
    "NewCardHost",
    "NewCardHostProps",
    "Notice",
    "NoticeProps",
    "RefusalText",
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
