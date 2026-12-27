import { createElement, useState, useSyncExternalStore } from "react"
import {
  cardReader,
  isUnknownValue,
  writerOf,
  type DataRuntime,
} from "simetra/data"
import {
  encodeItemValue,
  sectionLineFields,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntrySection,
  type CommandError,
} from "simetra/model"
import {
  consequenceText,
  createFormController,
  resolveText,
  resolveTitle,
  type DraftLine,
  type FormAnswer,
  type FormChange,
  type FormSection,
  type LineFieldChange,
  type LinesComparison,
  type MessageKey,
  type ServerLines,
  type TextOptions,
} from "simetra/ui/model"

/*
 * Екран нового документа з рядками, як його написав би застосунок: свій React і
 * лише публічні входи `simetra/data`, `simetra/model` і `simetra/ui/model`.
 * Імпорт сюди внутрішнього модуля означав би, що власному екранові публічного
 * входу бракує. Тексти, яких платформа не дає, — у `OWN`.
 */

const OWN = {
  readAgain: "Read again",
  addLine: "Add a line",
  removeLine: "Remove the line",
  enteredOnly: "Only in your lines",
  serverOnly: "Only on the server",
  reordered: "The order differs",
  unsaved: "Not saved yet",
} as const

export interface OwnDocumentProps {
  readonly runtime: DataRuntime
  readonly entry: CatalogEntry
  readonly scope?: string
  readonly texts?: TextOptions
}

function openForm({ runtime, entry, scope }: OwnDocumentProps) {
  const writer = writerOf(runtime)
  const object = `${entry.kind}.${entry.name}`
  return createFormController({
    target: {
      new: true,
      entry,
      timezone: "UTC",
      ...(scope === undefined ? {} : { scope }),
    },
    open: (id) =>
      cardReader(runtime, {
        object,
        id,
        tabularSections: entry.tabularSections.map(({ name }) => name),
      }),
    writer: {
      create: (key, content) =>
        writer.perform(
          object,
          "create",
          { new: true, ...(key === undefined ? {} : { key }) },
          content
        ),
      update: (key, content, base) =>
        writer.perform(object, "update", { key, ...base }, content),
      defaults: () => writer.defaults(object),
    },
  })
}

/** Введене поле: значення для форми й відмова кодека, якщо вона є. */
function entered(
  attribute: CatalogEntryAttribute,
  text: string
): { value: unknown; error?: CommandError } {
  const value =
    text === ""
      ? null
      : attribute.type === "Integer" && /^-?\d+$/.test(text)
        ? Number(text)
        : text
  const encoded = encodeItemValue(attribute, value, attribute.name, "attribute")
  return "error" in encoded ? { value, error: encoded.error } : { value }
}

const shownText = (value: unknown) =>
  value === null || value === undefined ? "" : String(value)

export function OwnDocumentScreen(props: OwnDocumentProps) {
  const { entry, texts = { locale: "en" } } = props
  const [form] = useState(() => openForm(props))
  // Дії й введення належать кадрові, який людина бачить.
  const state = useSyncExternalStore(form.subscribe, form.getState)
  const [lost, setLost] = useState<FormAnswer>()

  const text = (key: MessageKey) => resolveText(key, texts)
  const refusal = (error: Parameters<typeof consequenceText>[0]) =>
    text(consequenceText(error).key)
  const path = `catalog.${entry.kind}.${entry.name}`
  const titleOf = ({ name, title }: CatalogEntrySection) =>
    resolveTitle(`${path}.${name}`, title, name, texts)

  const change = (...changes: FormChange[]) =>
    setLost(state.change(changes).find((answer) => answer !== "ok"))
  const button = (
    name: string,
    label: string,
    run: (() => unknown) | undefined
  ) =>
    createElement(
      "button",
      {
        key: name,
        type: "button",
        "data-do": name,
        disabled: run === undefined,
        onClick: run,
      },
      label
    )

  const header = entry.attributes
    .filter(({ type, insert }) => type === "String" && insert)
    .map((attribute) => {
      const { name } = attribute
      const error = state.fieldErrors[name]
      return createElement(
        "label",
        { key: name },
        createElement("input", {
          "data-field": name,
          value: shownText(state.values[name]),
          onChange: (event: { target: { value: string } }) =>
            change({ field: name, ...entered(attribute, event.target.value) }),
        }),
        error === undefined
          ? null
          : createElement("span", { "data-field-error": name }, refusal(error)),
        state.serverRead && state.edited.has(name)
          ? createElement(
              "span",
              { "data-server": name },
              state.serverUnknown.has(name)
                ? text("value.unknown")
                : shownText(state.shown?.values[name])
            )
          : null
      )
    })

  const valueOf = (line: DraftLine, { name }: CatalogEntryAttribute) =>
    isUnknownValue(line.values, name)
      ? text("value.unknown")
      : shownText(line.values[name])

  const difference = (change: LineFieldChange) =>
    createElement(
      "li",
      { key: change.name, "data-differs": change.name },
      `${shownText(change.entered)} / ${
        change.serverUnknown ? text("value.unknown") : shownText(change.server)
      }`
    )
  const differences = (
    { keyName }: CatalogEntrySection,
    { enteredOnly, serverOnly, changed, reordered }: LinesComparison
  ) =>
    createElement(
      "div",
      { "data-differences": "" },
      ...enteredOnly.map((line) =>
        createElement(
          "p",
          { key: `e${line[keyName]}`, "data-entered-only": line[keyName] },
          OWN.enteredOnly
        )
      ),
      ...serverOnly.map((line) =>
        createElement(
          "p",
          { key: `s${line[keyName]}`, "data-server-only": line[keyName] },
          OWN.serverOnly
        )
      ),
      ...changed.map(({ entered: line, fields }) =>
        createElement(
          "ul",
          { key: `c${line[keyName]}`, "data-changed": line[keyName] },
          fields.map(difference)
        )
      ),
      reordered ? createElement("p", null, OWN.reordered) : null
    )
  const serverSide = (section: CatalogEntrySection, server: ServerLines) =>
    createElement(
      "div",
      { "data-server-lines": server.read ? "read" : "reading" },
      server.read
        ? [
            createElement(
              "ul",
              { key: "lines" },
              server.lines.map((line) =>
                createElement(
                  "li",
                  { key: line.key, "data-server-line": line.key },
                  section.attributes.map((a) => valueOf(line, a)).join(" ")
                )
              )
            ),
            createElement(
              "div",
              { key: "differences" },
              differences(section, server.differences)
            ),
          ]
        : text("state.refreshing")
    )

  const table = (section: CatalogEntrySection, shown: FormSection) => {
    const { name, keyName } = section
    const { lines, edited, blocked, lineErrors, error, server } = shown
    const written = new Set(sectionLineFields(section).map((f) => f.name))
    const columns = section.attributes.filter(
      (a) => a.name !== keyName && written.has(a.name)
    )
    const cell = (line: DraftLine, attribute: CatalogEntryAttribute) => {
      const wrong = lineErrors[line.key]?.[attribute.name]
      return createElement(
        "td",
        { key: attribute.name },
        createElement("input", {
          "data-cell": attribute.name,
          value: valueOf(line, attribute),
          disabled: blocked !== undefined,
          "aria-invalid": wrong !== undefined,
          onChange: (event: { target: { value: string } }) =>
            change({
              section: name,
              type: "cell",
              rowId: line.key,
              attribute: attribute.name,
              ...entered(attribute, event.target.value),
            }),
        }),
        wrong === undefined
          ? null
          : createElement(
              "span",
              { "data-cell-error": attribute.name },
              refusal(wrong)
            )
      )
    }
    return createElement(
      "section",
      { key: name, "data-section": name },
      createElement("h2", null, titleOf(section)),
      edited
        ? createElement("p", { "data-section-edited": "" }, OWN.unsaved)
        : null,
      error === undefined
        ? null
        : createElement("p", { "data-section-error": "" }, refusal(error)),
      blocked === undefined
        ? null
        : createElement(
            "p",
            { "data-blocked": blocked },
            text(`lines.${blocked}`)
          ),
      createElement(
        "table",
        null,
        createElement(
          "tbody",
          null,
          lines.map((line) =>
            createElement(
              "tr",
              { key: line.key, "data-line": line.key },
              ...columns.map((attribute) => cell(line, attribute)),
              createElement(
                "td",
                { key: "remove" },
                button(
                  "removeLine",
                  OWN.removeLine,
                  blocked === undefined
                    ? () =>
                        change({
                          section: name,
                          type: "remove",
                          rowId: line.key,
                        })
                    : undefined
                )
              )
            )
          )
        )
      ),
      button(
        "addLine",
        OWN.addLine,
        blocked === undefined
          ? () => change({ section: name, type: "add" })
          : undefined
      ),
      server === undefined ? null : serverSide(section, server)
    )
  }

  const held = entry.tabularSections.filter(({ name }) =>
    state.transferBlockedBy.has(name)
  )
  // Та сама відмова вже стоїть біля поля чи над ТЧ: двічі її не кажемо.
  const { error } = state
  const placed =
    Object.values(state.fieldErrors).some((at) => at === error) ||
    Object.values(state.sections).some((section) => section.error === error)
  const conflict = state.state === "conflict"
  return createElement(
    "form",
    { "data-stage": state.stage, "data-state": state.state },
    error === undefined || placed
      ? null
      : createElement("p", { "data-error": "" }, refusal(error)),
    lost === undefined
      ? null
      : createElement("p", { "data-lost": lost }, text("state.inputLost")),
    ...header,
    ...entry.tabularSections.flatMap((section) => {
      const shown = state.sections[section.name]
      return shown === undefined ? [] : [table(section, shown)]
    }),
    // До дії: чого «Перенести» не візьме і що прибере «Взяти серверне».
    held.length === 0
      ? null
      : createElement(
          "p",
          { "data-transfer-blocked": "" },
          `${text("lines.transferBlocked")} ${held.map(titleOf).join(", ")}`
        ),
    button(
      "save",
      text("action.save"),
      state.canSave ? () => form.save() : undefined
    ),
    button(
      "cancel",
      text(conflict ? "action.takeServer" : "action.cancel"),
      state.cancel
    ),
    conflict
      ? button("transfer", text("action.transfer"), state.transfer)
      : null,
    state.dismiss === undefined
      ? null
      : button("dismiss", text("action.dismiss"), state.dismiss),
    state.reread === undefined
      ? null
      : button("reread", OWN.readAgain, state.reread)
  )
}
