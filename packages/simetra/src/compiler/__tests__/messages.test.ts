import { describe, expect, it } from "vitest"
import {
  BATCH_MAX,
  COMMAND_SETTING,
  SCHEMA_RULES,
  SESSION_CLAIMS_SETTING,
} from "simetra/model"
import {
  COMPILER_RULES,
  MESSAGES,
  renderMessage,
  compile,
  type RuleCode,
} from "simetra/compiler"
import { metaFiles, project } from "./helpers"
import {
  diagnostic,
  isRepairError,
  type DiagnosticParams,
} from "../diagnostics"
import type { CommandContextWrite } from "../sql/command-context"
import type { DefinerReadsForm } from "../sql/definer-reads"
import type { HeadConstruct } from "../sql/query-shape"
import type { SetFunctionReason } from "../sql/function-shape"
import type { PolicyFunctionReason } from "../sql/policy-functions"

const ALL_RULES: RuleCode[] = [...SCHEMA_RULES, ...COMPILER_RULES]

// Параметри, яких вимагають тексти: порожні params дали б "undefined" у рядку.
const PARAMS = new Proxy(
  {},
  { get: (_, key) => (key === "then" ? undefined : `<${String(key)}>`) }
) as Record<string, string>

describe("messages catalog", () => {
  it("every rule has a message", () => {
    for (const code of ALL_RULES) {
      const entry = MESSAGES[code]
      expect(entry, code).toBeDefined()
      expect(entry.message(PARAMS).trim(), `${code} message`).not.toBe("")
      if (entry.hint !== undefined) {
        const hint = entry.hint
        const text = typeof hint === "string" ? hint : hint(PARAMS)
        expect(text.trim(), `${code} hint`).not.toBe("")
      }
    }
  })

  // `${…}` у звичайному рядку людина побачила б дослівно, замість значення.
  // Гілки, яких ці параметри не вмикають, тримає лінт
  // (`no-template-curly-in-string`)
  it("no text shows an unfilled placeholder", () => {
    const shown = ALL_RULES.flatMap((code) => {
      const { message, hint } = MESSAGES[code]
      return [message, hint].flatMap((text) => {
        const composed = typeof text === "function" ? text(PARAMS) : text
        return composed?.includes("${") === true ? [code] : []
      })
    })
    expect(shown).toEqual([])
  })

  it("plan.folder-item-parent with folders gives the query of the rows", () => {
    const hint = MESSAGES["plan.folder-item-parent"].hint!
    if (typeof hint === "string") throw new Error("the hint has no params")
    expect(hint({ folder: "is_folder", show: "SELECT 1" })).toContain(
      "SELECT 1"
    )
  })

  // Базі з libc чи правилами ICU не допоможе жодне значення поля: порада
  // змінити його повернула б ту саму відмову
  it.each(["plan.database-locale", "roles.database-locale"] as const)(
    "%s advises to change sortLanguage only for a language the database has",
    (code) => {
      const hint = MESSAGES[code].hint!
      if (typeof hint === "string") throw new Error("the hint has no params")
      expect(hint({ databaseLanguage: "uk" })).toContain('"uk"')
      expect(hint({})).not.toContain("sortLanguage")
    }
  )

  // Звіт іншого формату лагодить лише нова репетиція: відмова це й каже
  it("apply.rehearsal-stale for another format names the action", () => {
    const hint = MESSAGES["apply.rehearsal-stale"].hint!
    expect(typeof hint === "string" ? hint : hint({})).toContain(
      "Rehearse this plan again on a copy"
    )
  })

  // Порада «виправ рядок» за тайм-ауту чи браку права веде не туди
  it.each([
    ["22003", "correct the row"],
    ["57014", "statementTimeoutMs"],
    ["42501", "privilege"],
    ["53200", "fix the cause on the server"],
  ])(
    "apply.promotion-check-failed advises by the code %s",
    (sqlstate, advice) => {
      const hint = (code: string) =>
        renderMessage({
          code: "apply.promotion-check-failed",
          params: { kind: "loss", table: "t", columns: "c", sqlstate: code },
        }).hint
      expect(hint(sqlstate)).toContain(advice)
      if (sqlstate !== "22003")
        expect(hint(sqlstate)).not.toContain("correct the row")
    }
  )

  it("plan.foreign-function-executable shows only the ways out the census needs, without DROP", () => {
    const params = {
      count: 1,
      objects: "FUNCTION ops.f() OWNER boss: app (GRANT)",
      public: "",
      grants: "REVOKE EXECUTE ON ROUTINE ops.f() FROM app;",
      memberships: "",
      owners: "",
      definers: "",
      superusers: "",
      underived: "",
      ranges: "",
      operators: "",
      casts: "",
      manual: "",
    }
    const { message, hint } = renderMessage({
      code: "plan.foreign-function-executable",
      params,
    })
    expect(message).toContain(params.objects)
    expect(hint?.split("\n")).toHaveLength(3)
    expect(hint).toContain(params.grants)
    expect(hint).not.toContain("DROP")
  })

  it("plan.foreign-function-executable names the objects of every way out", () => {
    const groups = [
      "public",
      "grants",
      "memberships",
      "owners",
      "definers",
      "superusers",
      "underived",
      "ranges",
      "operators",
      "casts",
      "manual",
    ]
    const params = {
      count: 1,
      objects: "",
      ...Object.fromEntries(groups.map((group) => [group, `<${group}>`])),
      casts: "DROP CAST (ops.a AS ops.b);",
    }
    const { hint } = renderMessage({
      code: "plan.foreign-function-executable",
      params,
    })
    const lines = hint!.split("\n")
    for (const group of groups)
      expect(lines).toContain(params[group as "casts"])
    // Готова команда видалення — лише для приведення: функцію видаляють словами
    expect(lines.filter((line) => line.includes("DROP"))).toEqual([
      params.casts,
    ])
  })

  it("lists the laziness rules", () => {
    expect(ALL_RULES as string[]).toEqual(
      expect.arrayContaining([
        "attribute.lazy-not-allowed",
        "rights.carrier-lazy",
      ])
    )
  })

  it("lists the row budget rules: an error and a warning", () => {
    const row = diagnostic("attribute.row-over-budget", "a.meta.json", "", {
      row: "Gauge.lines",
      bytes: "5000000",
      budget: "4194304",
    })
    expect(row.severity).toBe("error")
    const lazy = diagnostic("attribute.lazy-over-budget", "a.meta.json", "", {
      object: "Gauge",
      bytes: "5000000",
      budget: "4194304",
    })
    expect(lazy.severity).toBe("warning")
    expect(renderMessage(lazy).message).toBe(
      "Lazy attributes of Gauge may take 5000000 bytes together, over the response budget of 4194304"
    )
  })

  it("the catalog has no entries outside the rule lists", () => {
    expect(Object.keys(MESSAGES).sort()).toEqual([...ALL_RULES].sort())
  })

  it("file.schema gets the Zod text", async () => {
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        "catalogs/Item/Item.meta.json": { kind: "Catalog", name: 7 },
      })
    )
    const d = result.diagnostics.find((x) => x.code === "file.schema")
    expect(d?.message).toMatch(/^Invalid input/)
  })

  it("physical.reserved-word does not claim a keyword must always be quoted", () => {
    // COL_NAME_KEYWORD (`position`) у ролі імені колонки лапок не потребує
    const entry = MESSAGES["physical.reserved-word"]
    const params = { name: "position" }
    expect(entry.message(params)).not.toMatch(/must be quoted/)
    expect(entry.message(params)).toBe(
      "Physical name position is a PostgreSQL keyword; some positions need it quoted"
    )
  })

  it("the codes of the presentation block name the rule and the exact fix", () => {
    // Кожен рядок: код, параметри, і фрагменти повідомлення та
    // підказки, що називають саме правило й виправлення цього коду. Підказка
    // «для годиться» без цих слів червоніє.
    type Row = {
      code: RuleCode
      params: Record<string, string>
      message: string[]
      hint: string[]
    }
    const rows: Row[] = [
      {
        code: "condition.value-invalid",
        params: {},
        message: ["isNull takes none", "1 to 200"],
        hint: ['"op": "isNull"', "a list for in"],
      },
      {
        code: "condition.limits",
        params: {},
        message: ["8 levels", "64 nodes"],
        hint: ["Flatten nested and/or/not", "together with the shared ones"],
      },
      {
        code: "form.nesting",
        params: { parent: "group", child: "tab", expected: "group, field" },
        message: ['type "tab"', "inside group"],
        hint: [
          "Allowed children of group: group, field",
          "A tab goes only into tabs",
        ],
      },
      {
        code: "form.limits",
        params: {},
        message: ["8 levels", "200 elements"],
        hint: ["Flatten nested groups", "component"],
      },
      {
        code: "formLayer.limits",
        params: {},
        message: ["200 operations", "50 keys", "1000 characters"],
        hint: ["differ from the base form"],
      },
      {
        code: "formLayer.add-source",
        params: {},
        message: ["exactly one source"],
        hint: [
          "attribute",
          "relatedList",
          "component",
          "UUID of an InterfaceComponent",
        ],
      },
      {
        code: "interfaceCommand.target",
        params: {},
        message: ["exactly one of action, handler and standard"],
        hint: [
          "handler (with optional requires and writes)",
          "placement and title are required",
        ],
      },
      {
        code: "interfaceCommand.mark",
        params: { action: "mark", expected: "required" },
        message: ['"mark" goes both ways and needs mark'],
        hint: ['"mark": true', '"mark": false'],
      },
      {
        code: "interfaceCommand.mark",
        params: { action: "create", expected: "forbidden" },
        message: ['"create" has one direction and takes no mark'],
        hint: ['Remove the "mark" key'],
      },
      {
        code: "interface.name-duplicate",
        params: { name: "save", expected: "duplicate" },
        message: ['"save" is declared twice'],
        hint: ["unique within their array", "remove the repeated entry"],
      },
      {
        code: "interface.name-duplicate",
        params: { name: "table", expected: "built-in" },
        message: ['"table" is built in'],
        hint: ['Remove "table" from interface.listViews'],
      },
      {
        code: "form.element-duplicate",
        params: {
          element: "field",
          attribute: "total",
          first: "/a/0",
          at: "/a/1",
        },
        message: ['Attribute "total" already has a field', "/a/0", "/a/1"],
        hint: ["by the id of the model element", "remove the repeated element"],
      },
      {
        code: "form.element-duplicate",
        params: {
          element: "table",
          attribute: "goods",
          first: "/a/0",
          at: "/a/1",
        },
        message: ['Tabular section "goods" already has a table'],
        hint: ["one tabular section has one table"],
      },
      {
        code: "form.standard-section-column",
        params: { section: "delta", name: "archetype" },
        message: [
          'Column "archetype"',
          'table "delta"',
          "standard tabular section",
        ],
        hint: [
          "Columns of a standard tabular section are not addressed",
          'Remove the column element from table "delta"',
        ],
      },
      {
        code: "interface.target-kind",
        params: {
          role: "subsystem.nested",
          kind: "Catalog",
          name: "Item",
        },
        message: ['Catalog "Item"', "an object of kind Subsystem"],
        hint: ["Name an object of kind Subsystem"],
      },
      {
        code: "file.unknown-key",
        params: { key: "bogus", kind: "EventSubscription" },
        message: ['Unknown key "bogus" in an EventSubscription file'],
        hint: ["remove it"],
      },
      {
        code: "interface.target-kind",
        params: {
          role: "subsystem.object",
          kind: "Enumeration",
          name: "Color",
        },
        message: ["a subsystem shows only what a person can open"],
        hint: ["a catalog, a document, a report or a register"],
      },
      {
        code: "form.required-missing",
        params: {
          kind: "Catalog",
          object: "Item",
          attribute: "title",
          requiredOn: "create",
        },
        message: ['required attribute "title"', "required on create"],
        hint: ['"attribute": "title"', '"filledByCode": true'],
      },
      {
        code: "form.required-missing",
        params: {
          kind: "Catalog",
          object: "Item",
          attribute: "date",
          builtIn: "yes",
        },
        message: ['"date"'],
        hint: ['"attribute": "date"'],
      },
      ...(["form.required-missing", "form.read-only-unfilled"] as const).map(
        (code) => ({
          code,
          params: {
            kind: "Catalog",
            object: "Item",
            attribute: "description",
            requiredOn: "create",
            builtIn: "yes",
            setting: "descriptionRequired",
          },
          message: ['"description"', "required on create"],
          hint: [
            '"descriptionRequired": false',
            "beforeWrite",
            "SQL handler",
            "fillCheck",
          ],
        })
      ),
      {
        code: "form.required-missing",
        params: {
          kind: "Document",
          object: "Order",
          attribute: "date",
          autotime: "yes",
          builtIn: "yes",
        },
        message: ["every form of a document carries its date"],
        hint: ['"attribute": "date"'],
      },
      {
        code: "form.required-missing",
        params: {
          kind: "Document",
          object: "Order",
          attribute: "reason",
          requiredOn: "posting",
        },
        message: ["required on posting", "cannot post"],
        hint: ['"attribute": "reason"', '"filledByCode": true'],
      },
      {
        code: "form.read-only-unfilled",
        params: {
          kind: "Document",
          object: "Order",
          section: "lines",
          attribute: "amount",
          requiredOn: "posting",
        },
        message: ['column of tabular section "lines"', "cannot post"],
        hint: ['"filledByCode": true', '"defaultValue"', '"readOnly"'],
      },
      {
        code: "form.read-only-unfilled",
        params: {
          kind: "Document",
          object: "Order",
          attribute: "date",
          autotime: "yes",
          builtIn: "yes",
        },
        message: ["could not give or change the day"],
        hint: ['Remove "readOnly"'],
      },
      {
        code: "form.related-list-target",
        params: {
          kind: "Catalog",
          object: "Card",
          sourceKind: "Catalog",
          source: "Link",
          attribute: "note",
          attributes: "owner, card",
        },
        message: ['"note" of Catalog "Link"', 'Catalog "Card"'],
        hint: ["Name one of: owner, card", "remove the element"],
      },
      {
        code: "form.related-list-target",
        params: {
          kind: "Catalog",
          object: "Card",
          sourceKind: "Catalog",
          source: "Link",
          attribute: "note",
          attributes: "",
        },
        message: ['"note"'],
        hint: ["has none: remove the element"],
      },
      {
        code: "form.related-list-target",
        params: {
          kind: "Catalog",
          object: "Product",
          sourceKind: "InformationRegister",
          source: "Prices",
          attribute: "price",
          attributes: "product",
          register: "yes",
        },
        message: ['"price" of InformationRegister "Prices"', "not a dimension"],
        hint: ["by one of its dimensions", "Name one of: product"],
      },
      {
        code: "form.related-list-register-unread",
        params: { kind: "InformationRegister", name: "Rates" },
        message: ['InformationRegister "Rates"', "no document that writes it"],
        hint: ["registerMovements", "remove the element"],
      },
      {
        code: "form.slot-duplicate",
        params: { key: "side", first: "/a" },
        message: ['"side" repeats', "/a"],
        hint: ["rename the key", "remove the element"],
      },
      {
        code: "form.contribution-slot-unknown",
        params: {
          kind: "Catalog",
          object: "Item",
          slot: "foot",
          slots: "side",
        },
        message: ['slot "foot"', 'Catalog "Item"'],
        hint: ["(side)", "remove the contribution"],
      },
      {
        code: "form.contribution-slot-unknown",
        params: {
          kind: "Catalog",
          object: "Item",
          slot: "foot",
          declared: "no-form",
        },
        message: ['slot "foot"'],
        hint: ["declare presentation.form", '"key": "foot"'],
      },
      {
        code: "form.pinned-conditional",
        params: {},
        message: ["pinned: true and visibleWhen"],
        hint: ['remove "pinned" or "visibleWhen"'],
      },
      {
        code: "form.component-param-unknown",
        params: { component: "Panel", param: "tone", declared: "size" },
        message: ['no parameter "tone"'],
        hint: ["(declared: size)", 'remove "tone"'],
      },
      {
        code: "form.component-param-missing",
        params: { component: "Panel", param: "tone", type: "Integer" },
        message: ['required parameter "tone"'],
        hint: ['Add "tone"', '"defaultValue"', '"required": false'],
      },
      {
        code: "form.component-param-missing",
        params: {
          component: "Panel",
          param: "tone",
          type: "Bytes",
          literal: "none",
        },
        message: ['"tone"'],
        hint: ["takes no literal", '"required": false'],
      },
      {
        code: "form.component-param-invalid",
        params: {
          component: "Panel",
          param: "tone",
          type: "Ref",
          values: "Red",
        },
        message: ["does not fit its type Ref"],
        hint: ["enumeration (Red)"],
      },
      {
        code: "form.component-param-invalid",
        params: {
          component: "Panel",
          param: "tone",
          type: "Json",
          literal: "none",
        },
        message: ["type Json"],
        hint: ["takes no literal", 'remove "tone"'],
      },
      {
        code: "form.component-param-invalid",
        params: { component: "Panel", param: "tone", type: "Date" },
        message: ["type Date"],
        hint: ["a value of type Date"],
      },
      {
        code: "interface.command-action-unknown",
        params: {
          name: "markDeletion",
          kind: "Catalog",
          object: "Item",
          actions: "",
          replacement: "two-way",
        },
        message: ['"markDeletion"', 'Catalog "Item"'],
        hint: [
          '"standard": "markDeletion"',
          '"mark": true',
          'remove the "id" key',
        ],
      },
      {
        code: "interface.command-requires-unknown",
        params: {
          name: "post",
          kind: "Catalog",
          object: "Item",
          actions: "read, create",
        },
        message: ['requires names "post"', 'Catalog "Item"'],
        hint: ["read, create", "customActions", 'remove "requires"'],
      },
      {
        code: "interface.standard-command-unknown",
        params: {
          kind: "Catalog",
          object: "Item",
          command: '"standard": "post"',
          commands: '"standard": "create"',
        },
        message: ['no standard command "standard": "post"'],
        hint: ["Remove this entry", '"standard": "create"'],
      },
      {
        code: "interface.standard-command-duplicate",
        params: {
          kind: "Catalog",
          object: "Item",
          command: '"standard": "update"',
          first: "/presentation/commands/0",
        },
        message: ["declared twice"],
        hint: ["/presentation/commands/0", "remove this entry"],
      },
      {
        code: "interface.subsystem-cycle",
        params: { cycle: '"A" → "B" → "A"' },
        message: ['"A" → "B" → "A"', "cycle"],
        hint: ["type subsystem", "items"],
      },
      {
        code: "interface.subsystem-command-unknown",
        params: {
          kind: "Catalog",
          object: "Item",
          command: "abc",
          reason: "removed",
          commands: "def",
        },
        message: ['"abc"', "is removed", "show nothing"],
        hint: ['"removed"', "remove the item", "def"],
      },
      {
        code: "interface.subsystem-register-unread",
        params: { kind: "InformationRegister", name: "Rates" },
        message: [
          'InformationRegister "Rates"',
          "not in the client catalog",
          "no document that writes it",
        ],
        hint: [
          "only a register the client catalog carries",
          "the item",
          "registerMovements",
        ],
      },
      {
        code: "interface.code-name-undeclared",
        params: { list: "pages", name: "stats", declared: "home" },
        message: ['"stats"', "project.interface.pages"],
        hint: ["declared: home", "interface.pages in project.meta.json"],
      },
      {
        code: "file.unknown-key",
        params: { key: "bogus" },
        message: ['Unknown key "bogus"'],
        hint: ["strict at every depth", "move the key", "remove it"],
      },
      {
        code: "interface.condition-operator",
        params: {
          ...{
            kind: "Catalog",
            object: "Gauge",
            attribute: "amount",
            type: "Numeric",
          },
          op: "contains",
          reason: "text-only",
          operators: "eq, ne",
        },
        message: ['"contains"', '"amount"'],
        hint: ["only to String and Text", "eq, ne"],
      },
      {
        code: "interface.condition-lazy",
        params: {
          ...{
            kind: "Catalog",
            object: "Gauge",
            attribute: "amount",
            type: "Numeric",
          },
        },
        message: ['lazy attribute "amount"'],
        hint: ['"load": "eager"'],
      },
      {
        code: "interface.condition-value",
        params: {
          kind: "Catalog",
          object: "Gauge",
          attribute: "amount",
          type: "Numeric",
        },
        message: ["not of its type"],
        hint: ["Numeric and BigInt as a string"],
      },
      {
        code: "interface.condition-value",
        params: {
          kind: "Catalog",
          object: "Gauge",
          attribute: "amount",
          type: "Ref",
          form: "enum",
          values: "Low, High",
        },
        message: ["not of its type"],
        hint: ["(Low, High)"],
      },
      {
        code: "interface.condition-value",
        params: {
          kind: "Catalog",
          object: "Gauge",
          attribute: "amount",
          type: "Ref",
          form: "pair",
        },
        message: ["not of its type"],
        hint: ['"op": "isNull"'],
      },
      {
        code: "interface.query-key-attribute",
        params: {
          kind: "Catalog",
          object: "Deal",
          attribute: "note",
          type: "Text",
          attributes: "owner, party",
        },
        message: ['"note" (Text) of Catalog "Deal"', "holds no record key"],
        hint: ["Name one of: owner, party"],
      },
      {
        code: "interface.query-key-attribute",
        params: {
          kind: "Catalog",
          object: "Deal",
          attribute: "note",
          type: "Text",
          attributes: "",
        },
        message: ['"note"'],
        hint: ["has none: remove the query"],
      },
      {
        code: "interface.sort-field",
        params: {
          ...{
            kind: "Catalog",
            object: "Gauge",
            attribute: "amount",
            type: "Numeric",
          },
          reason: "equality-only",
        },
        message: ['"amount"', "has no order"],
        hint: ['remove this entry from "sort"'],
      },
      {
        code: "interface.group-field",
        params: {
          ...{
            kind: "Catalog",
            object: "Gauge",
            attribute: "amount",
            type: "Numeric",
          },
        },
        message: ['cannot be grouped by "amount"'],
        hint: ['Remove "groupBy"'],
      },
      {
        code: "interface.condition-operator",
        params: {
          kind: "Catalog",
          object: "Gauge",
          attribute: "amount",
          type: "Json",
          op: "eq",
          reason: "only-isNull",
          operators: "isNull",
        },
        message: ['"eq"'],
        hint: ["only checked for presence"],
      },
      {
        code: "interface.condition-operator",
        params: {
          kind: "Catalog",
          object: "Gauge",
          attribute: "amount",
          type: "Ref",
          op: "lt",
          reason: "equality-only",
          operators: "eq, ne",
        },
        message: ['"lt"'],
        hint: ["has no order"],
      },
      {
        code: "interface.sort-field",
        params: {
          kind: "Catalog",
          object: "Gauge",
          attribute: "amount",
          type: "Text",
          reason: "lazy",
        },
        message: ["is lazy"],
        hint: ['remove this entry from "sort"'],
      },
      {
        code: "interface.sort-field",
        params: {
          kind: "Catalog",
          object: "Gauge",
          attribute: "amount",
          type: "Key",
          reason: "key-not-last",
        },
        message: ['names the key "amount"'],
        hint: ['to the end of "sort"'],
      },
      {
        code: "interface.sort-field",
        params: {
          kind: "Catalog",
          object: "Gauge",
          attribute: "amount",
          type: "Key",
          reason: "too-many",
          max: "4",
        },
        message: ["more than 4"],
        hint: ["remove the extra entries"],
      },
    ]
    for (const row of rows) {
      const d = diagnostic(row.code, "a.meta.json", "/x", row.params)
      const { message, hint } = renderMessage(d)
      for (const part of row.message) {
        expect(message, `${row.code} message`).toContain(part)
      }
      expect(hint, `${row.code} hint`).toBeDefined()
      for (const part of row.hint) {
        expect(hint, `${row.code} hint`).toContain(part)
      }
    }
  })

  it("saveMode.reopen-autosave states the rule and the fix", () => {
    const entry = MESSAGES["saveMode.reopen-autosave"]
    const params = { kind: "Document", object: "Invoice" }
    expect(entry.message(params)).toBe(
      'Document "Invoice" posts movements and has saveMode "autosave"'
    )
    const hint = entry.hint
    expect(hint).toContain("posts it again")
    expect(hint).toContain('saveMode: "explicit"')
  })

  it("register.field-unique names the field, the rule and the fix", () => {
    const { message, hint } = renderMessage(
      diagnostic("register.field-unique", "a.meta.json", "", {
        name: "code",
        register: "Notes",
      })
    )
    expect(message).toContain('"code"')
    expect(message).toContain('"Notes"')
    expect(hint).toContain("Only the record key")
    expect(hint).toContain("Remove unique")
  })

  it("register.no-fields names the register, the rule and the fix", () => {
    const { message, hint } = renderMessage(
      diagnostic("register.no-fields", "a.meta.json", "", { name: "Notes" })
    )
    expect(message).toContain('"Notes"')
    expect(hint).toContain("needs at least one data column")
    expect(hint).toContain("Add a dimension, a resource or an attribute")
  })

  it("rights.requires-missing tells about the denial of append only for a record-set kernel", () => {
    const hintOf = (extra: Record<string, string>) =>
      renderMessage(
        diagnostic("rights.requires-missing", "a.meta.json", "", {
          object: "Notes",
          action: "write",
          requires: "append",
          extent: "any",
          role: "Writer",
          ...extra,
        })
      ).hint
    const fix = "Grant the required action"
    const denial = "also removes append"
    expect(hintOf({ kernel: "recordSet" })).toContain(fix)
    expect(hintOf({})).toContain(fix)
    expect(hintOf({ kernel: "recordSet" })).toContain(denial)
    expect(hintOf({})).not.toContain(denial)
    // Операція `write` є: підказка не каже, що грантом ніхто не скористається.
    expect(hintOf({ kernel: "recordSet" })).not.toContain("no operation")
  })

  describe("records in the way of a new register key", () => {
    const hintOf = (code: RuleCode, params: Record<string, string>) =>
      renderMessage(
        diagnostic(code, "a.meta.json", "", {
          table: "app.price",
          rows: 2,
          periodicity: "Month",
          timezone: "UTC",
          column: "",
          step: 1,
          ...params,
        })
      ).hint
    const SHOW = { show: "SELECT 1" }
    const SQL = "SQL as the owner"
    const OPERATION = "runtime.run"
    const LIMIT = "operations.write"

    // `period` у `filter`: без нього `replace` зітре всю історію ключа.
    it.each([
      ["plan.register-period-untruncated", '"merge"'],
      ["apply.register-period-untruncated", '"merge"'],
      ["plan.register-key-duplicates", "period"],
      ["apply.register-key-duplicates", "period"],
    ] as const)("%s names SQL and the operation", (code, detail) => {
      const hint = hintOf(code, SHOW)
      for (const part of [
        SHOW.show,
        SQL,
        OPERATION,
        '"replace"',
        detail,
        LIMIT,
      ])
        expect(hint).toContain(part)
    })

    // Ключ, розірваний між пакетами, лишився б без запису, якби другий пакет упав.
    it("names the limit of a batch and keeps one key in one batch", () => {
      const code = "plan.register-period-untruncated"
      const hint = hintOf(code, SHOW)
      expect(hint).toContain(`up to ${BATCH_MAX} operations`)
      expect(hint).toContain("on one key in one batch")
    })

    it("a period that is not cut is left to SQL alone", () => {
      const code = "plan.register-period-untruncated"
      expect(hintOf(code, SHOW)).toContain("changed only with SQL")
    })

    it("a register that becomes periodic takes its records back by either way", () => {
      const hint = hintOf("plan.not-null-violation", {
        detail: "registerPeriod",
      })
      for (const part of [SQL, OPERATION, '"merge"', LIMIT])
        expect(hint).toContain(part)
    })

    // Записи підлеглого регістра пише проведення, а значення, які дає сама
    // зміна, ще не існують: операції `write` там нема що робити.
    it.each<[RuleCode, Record<string, string>]>([
      ["plan.register-period-untruncated", { ...SHOW, detail: "subordinate" }],
      ["plan.register-key-duplicates", { ...SHOW, detail: "subordinate" }],
      ["apply.register-period-untruncated", {}],
      ["apply.register-key-duplicates", {}],
      ["plan.not-null-violation", { detail: "registerPeriodSubordinate" }],
    ])("%s with %j does not name the operation", (code, params) => {
      expect(hintOf(code, params)).not.toContain(OPERATION)
    })
  })

  it("renderMessage returns the text of the diagnostic", () => {
    const d = diagnostic("identity.id-missing", "a.meta.json", "/id")
    expect(d.message).toBe("id is missing")
    expect(renderMessage(d)).toEqual({
      message: "id is missing",
      hint: "Run simetra fix to assign ids.",
    })
  })

  it("subscription.handler-assigns-mechanics names the problem and the way out", () => {
    const d = diagnostic(
      "subscription.handler-assigns-mechanics",
      "a.meta.json",
      "/handler",
      { function: "app.stamp", problem: "RETURN OLD" }
    )
    expect(renderMessage(d)).toEqual({
      message:
        "Handler app.stamp assigns a column the platform writes or replaces the row (RETURN OLD); the platform maintains updated_at, version, the author columns created_by_id, updated_by_id and the columns of transitions (posted, posted_at, posted_by_id, deletion_mark, published)",
      hint: "Change other columns of NEW and return NEW, or NULL to skip the write. A column of a transition changes only by its action: post, unpost, markDeletion, publish, unpublish.",
    })
  })

  it("subscription.handler-assigns-record-key names the problem, the rule and the way out", () => {
    const d = diagnostic(
      "subscription.handler-assigns-record-key",
      "a.meta.json",
      "/handler",
      { function: "app.stamp", problem: "new.period" }
    )
    const { message, hint } = renderMessage(d)
    expect(message).toContain("app.stamp")
    expect(message).toContain("(new.period)")
    expect(message).toContain("never change")
    expect(hint).toContain("Change only resources and attributes")
  })

  it.each([
    [
      "subscription.handler-assigns-scope",
      { function: "app.stamp", problem: "new.org_id" },
      ["app.stamp", "(new.org_id)", "the command names the scope"],
      "pass the scope in the values of create",
    ],
    [
      "subscription.source-movements",
      { source: "AccumulationRegister.Stock", event: "beforeDelete" },
      [
        "A beforeDelete subscription",
        "AccumulationRegister.Stock",
        "only the movement query",
      ],
      "use an onWrite or onDelete subscription",
    ],
  ] as const)(
    "%s names the problem, the rule and the way out",
    (code, params, rule, fix) => {
      const { message, hint } = renderMessage(
        diagnostic(code, "a.meta.json", "/handler", params)
      )
      for (const part of rule) expect(message).toContain(part)
      expect(hint).toContain(fix)
    }
  )

  it("identity.name-reserved tells the key of tabular sections from a standard element", () => {
    const params = { name: "tabularSections", kind: "Catalog" }
    const at = (extra: object) =>
      renderMessage(
        diagnostic("identity.name-reserved", "a.meta.json", "/n", {
          ...params,
          ...extra,
        })
      ).message
    expect(at({ sectionsKey: "tabularSections" })).toBe(
      'Name "tabularSections" is taken: rows of the kind Catalog hold their tabular sections under this key'
    )
    expect(at({})).toBe(
      'Name "tabularSections" is taken by a standard element of the kind Catalog'
    )
  })

  it("renderMessage omits the hint when the rule has none", () => {
    const d = diagnostic("identity.name-duplicate", "a", "/n", {
      name: "X",
      scope: "Y",
    })
    expect(renderMessage(d)).toEqual({ message: d.message })
  })

  it("plan.identity-trigger-locked renders every reason with its params", () => {
    const params = {
      trigger: "trg_x",
      table: "better_auth.user",
      login: "owner_login",
    }
    for (const reason of ["removed", "disabled"]) {
      const text = MESSAGES["plan.identity-trigger-locked"].message({
        ...params,
        reason,
      })
      for (const value of Object.values(params))
        expect(text, reason).toContain(value)
    }
  })

  it("sql.closed-shell puts the line on the statement only for dynamic SQL", () => {
    const text = (problem: string) =>
      renderMessage(
        diagnostic("sql.closed-shell", "a.sql", "", {
          function: "public.f",
          line: 7,
          problem,
        })
      ).message
    expect(text("dynamicSql")).toBe(
      "Function public.f is outside the closed shell: its body runs dynamic SQL (EXECUTE, a dynamic cursor or RETURN QUERY EXECUTE) at line 7"
    )
    // Решта проблем — про функцію цілком: рядок її початку.
    expect(text("volatility")).toBe(
      "Function public.f at line 7 is outside the closed shell: its volatility is not explicit"
    )
  })

  it("sql.grant-target-unqualified names the target for every reason", () => {
    const text = (reason: string, target: string) =>
      renderMessage(
        diagnostic("sql.grant-target-unqualified", "a.sql", "", {
          line: 3,
          statement: "GRANT",
          reason,
          target,
        })
      ).message
    expect(text("unqualified", "v")).toBe(
      "GRANT at line 3 has a target without a schema: v"
    )
    expect(text("typeReference", "s.f(s.t.c%type)")).toBe(
      "GRANT at line 3 has a %TYPE reference in the signature of s.f(s.t.c%type)"
    )
    expect(text("argumentType", "s.f(citext)")).toBe(
      "GRANT at line 3 has an argument type without a schema in s.f(citext)"
    )
  })

  it("sql.command-context-write names the function and the form", () => {
    // Повнота за типом: нова форма без запису тут — помилка `tsc`.
    const forms = Object.keys({
      setConfig: 0,
      setStatement: 0,
      functionOption: 0,
      nonLiteral: 0,
      settingsTable: 0,
      dynamicText: 0,
    } satisfies Record<CommandContextWrite, 0>)
    const messages = forms.map(
      (form) =>
        renderMessage(
          diagnostic("sql.command-context-write", "a.sql", "", {
            name: "public.f",
            form,
          })
        ).message
    )
    messages.forEach((message, i) => {
      expect(message).toContain("public.f")
      // Сирий ідентифікатор форми означав би пропущений текст.
      expect(message, `${forms[i]}`).not.toContain(forms[i])
    })
    expect(new Set(messages).size).toBe(forms.length)
  })

  it("a session write of debt SQL names what to remove from the debt function", () => {
    // Прийом реальної бази — перша зустріч споживача з правилом
    // (`docs/architecture/application-sql.md` «`search_path` і динамічний
    // текст»): текст називає оператор чи ім'я налаштування, а не лише форму.
    const cases: DiagnosticParams[] = [
      { form: "setConfig", setting: COMMAND_SETTING },
      { form: "setStatement", setting: "role" },
      { form: "setStatement", setting: "*" },
      { form: "functionOption", setting: SESSION_CLAIMS_SETTING },
      { form: "settingsTable" },
      { form: "nonLiteral" },
      { form: "dynamicText" },
    ]
    for (const code of [
      "sql.command-context-write",
      "sql.debt-session-write",
    ] as const) {
      const render = (p: DiagnosticParams) =>
        renderMessage(
          diagnostic(code, "a.sql", "", {
            name: "public.f",
            unit: "debt",
            ...p,
          })
        )
      const messages = cases.map((p) => render(p).message)
      cases.forEach((p, i) => {
        expect(messages[i]).toContain("public.f")
        if (p.setting !== undefined && p.setting !== "*") {
          expect(messages[i]).toContain(String(p.setting))
        }
      })
      expect(new Set(messages).size).toBe(cases.length)
      if (code === "sql.command-context-write") {
        // Борговий текст і підказка конверсії — не ті, що для закритого коду.
        const plain = renderMessage(
          diagnostic(code, "a.sql", "", {
            name: "public.f",
            form: "setConfig",
          })
        )
        expect(render(cases[0]!).message).not.toBe(plain.message)
        expect(render(cases[0]!).hint).not.toBe(plain.hint)
      }
    }
    expect(
      diagnostic("sql.command-context-write", "a.sql", "", {
        name: "public.f",
        form: "setConfig",
        setting: COMMAND_SETTING,
        unit: "debt",
      }).message
    ).toBe(
      `Debt SQL unit public.f changes a platform session setting: remove set_config('${COMMAND_SETTING}', …)`
    )
    const warning = diagnostic("sql.debt-session-write", "a.sql", "", {
      name: "public.f",
      form: "setStatement",
      setting: "role",
    })
    expect(warning.severity).toBe("warning")
    expect(warning.message).toBe(
      "Debt SQL unit public.f changes a protected session setting: remove SET or RESET of role"
    )
  })

  it("sql.head-not-allowed names the head, the construct, the detail and the chain", () => {
    // Повнота за типом: нова конструкція без запису тут — помилка `tsc`.
    const constructs = Object.keys({
      language: 0,
      searchPath: 0,
      setting: 0,
      sqlBody: 0,
      query: 0,
      statement: 0,
      call: 0,
      relation: 0,
      unqualified: 0,
      operator: 0,
      unread: 0,
    } satisfies Record<HeadConstruct, 0>)
    const render = (construct: string) =>
      renderMessage(
        diagnostic("sql.head-not-allowed", "a.sql", "", {
          head: "public.h",
          chain: "public.h → public.helper",
          construct,
          detail: "public.x",
          line: 3,
        })
      ).message
    const messages = constructs.map(render)
    messages.forEach((message, i) => {
      expect(message).toContain("public.h")
      expect(message).toContain("public.h → public.helper")
      expect(message).toContain("public.x")
      // Сирий ідентифікатор конструкції на місці тексту — пропущений запис.
      expect(message, `${constructs[i]}`).not.toBe(
        render("<construct>").replace("<construct>", constructs[i]!)
      )
    })
    expect(new Set(messages).size).toBe(constructs.length)
  })

  it("sql.platform-function-call of an ungrouped twin advises the grouped function, not that it writes", () => {
    const hint = (params: DiagnosticParams) =>
      renderMessage(
        diagnostic("sql.platform-function-call", "a.sql", "", {
          unit: "function:public.f()",
          function: "public.stock_balance_rows",
          line: 1,
          ...params,
        })
      ).hint!
    const advised = hint({ grouped: "public.stock_balance" })
    expect(advised).toMatch(/public\.stock_balance(?!_rows)/)
    expect(hint({})).toMatch(/write/)
    expect(advised).not.toMatch(/write/)
  })

  it("sql.definer-reads-rls gives every form its own text and hint", () => {
    // Повнота за типом: нова форма без запису тут — помилка `tsc`.
    const forms = Object.keys({
      function: 0,
      view: 0,
      materializedView: 0,
    } satisfies Record<DefinerReadsForm, 0>)
    const reads: DiagnosticParams[] = [
      { tables: "public.task, public.task_checklist" },
      { tables: "public.task" },
    ]
    const render = (params: DiagnosticParams) =>
      renderMessage(
        diagnostic("sql.definer-reads-rls", "a.sql", "", {
          object: "public.rpc",
          roles: "PUBLIC, simetra_user",
          line: 3,
          ...params,
        })
      )
    const rendered = forms.flatMap((form) =>
      reads.map((p) => render({ form, ...p }))
    )
    rendered.forEach(({ message }, i) => {
      expect(message).toContain("public.rpc")
      expect(message).toContain("PUBLIC, simetra_user")
      const tables = String(reads[i % reads.length]!.tables)
      if (tables !== "") expect(message).toContain(tables)
    })
    expect(new Set(rendered.map((d) => d.message)).size).toBe(rendered.length)
    expect(
      new Set(forms.map((form) => render({ form, tables: "t" }).hint)).size
    ).toBe(forms.length)
    const warning = diagnostic("sql.definer-reads-rls", "a.sql", "", {
      object: "public.rpc",
      form: "function",
      tables: "public.task",
      roles: "PUBLIC, simetra_user, simetra_anon",
      line: 1,
    })
    expect(warning.severity).toBe("warning")
    expect(warning.message).toBe(
      "Function public.rpc at line 1 runs as its owner (SECURITY DEFINER), PUBLIC, simetra_user, simetra_anon may have EXECUTE on it, and it reads tables under row-level security past the caller's rights: public.task"
    )
  })

  it("sql.head-settings names the function that reads the zone", () => {
    const text = (params: DiagnosticParams) =>
      renderMessage(
        diagnostic("sql.head-settings", "a.sql", "", {
          function: "public.f",
          line: 3,
          ...params,
        })
      ).message
    expect(text({})).toBe(
      "Function public.f at line 3 computes a day or a time, and does not set TimeZone"
    )
    expect(text({ through: "public.g" })).toContain("through public.g")
  })

  it("sql.function-settings-shell names RESET ALL as every setting", () => {
    const text = (setting: string) =>
      renderMessage(
        diagnostic("sql.function-settings-shell", "a.sql", "", {
          function: "public.h",
          setting,
        })
      ).message
    expect(text("security")).toBe(
      "ALTER FUNCTION public.h changes security of a function whose shell only its CREATE sets"
    )
    expect(text("*")).toBe(
      "ALTER FUNCTION public.h changes every setting (RESET ALL) of a function whose shell only its CREATE sets"
    )
  })

  // Платформне слово не є стандартною дією виду (спека запрошень §8): текст
  // «повторює стандартну дію» вводив би в оману.
  it("rights.custom-action-reserved tells a platform word from a standard action", () => {
    const texts = (["standard", "platform"] as const).map((reason) =>
      renderMessage(
        diagnostic("rights.custom-action-reserved", "a.meta.json", "", {
          action: "acceptInvitation",
          kind: "Catalog",
          reason,
        })
      )
    )
    expect(new Set(texts.map((t) => t.message)).size).toBe(2)
    expect(new Set(texts.map((t) => t.hint)).size).toBe(2)
    expect(texts[1]!.message).not.toContain("Catalog")
  })

  it("rights.custom-action-effects gives every reason its own text and hint", () => {
    const reasons = [
      "noWrite",
      "transitionColumn",
      "immutableColumn",
      "noTabularSections",
    ]
    const texts = reasons.map((reason) =>
      renderMessage(
        diagnostic("rights.custom-action-effects", "a.meta.json", "", {
          action: "stamp",
          reason,
        })
      )
    )
    expect(new Set(texts.map((t) => t.message)).size).toBe(reasons.length)
    expect(new Set(texts.map((t) => t.hint)).size).toBe(reasons.length)
  })

  it("renders every closed-form reason of a scope set function as a sentence", () => {
    const reasons: SetFunctionReason[] = ["language", "security", "searchPath"]
    for (const reason of reasons) {
      const { message } = renderMessage(
        diagnostic("scope.set-function-signature", "", "", {
          function: "public.f",
          reason,
        })
      )
      expect(message, `${reason}`).not.toMatch(new RegExp(`: ${reason}$`))
    }
  })

  it("sql.policy-helper-correlated renders every reason as a sentence and names the rest", () => {
    // Повнота за типом: нова причина без запису тут — помилка `tsc`.
    const reasons = Object.keys({
      parameters: 0,
      language: 0,
      volatility: 0,
      returns: 0,
      openSchema: 0,
      checkOwnKey: 0,
      policyRoles: 0,
    } satisfies Record<PolicyFunctionReason, 0>)
    const texts = reasons.map(
      (reason) =>
        renderMessage(
          diagnostic("sql.policy-helper-correlated", "a.sql", "", {
            schema: "public",
            name: "f",
            function: "public.f",
            reason,
            detail: "<rest>",
            line: 3,
          })
        ).message
    )
    texts.forEach((text, i) => {
      expect(text).toContain("public.f")
      expect(text).toContain("<rest>")
      expect(text, `${reasons[i]}`).not.toContain(`: ${reasons[i]}`)
    })
    expect(new Set(texts).size).toBe(reasons.length)
    const d = diagnostic("sql.policy-helper-correlated", "a.sql", "", {
      schema: "public",
      name: "f",
      function: "public.f",
      reason: "openSchema",
      line: 3,
    })
    expect(d.severity).toBe("error")
    expect(d.message).not.toContain("undefined")
    // Порада називає кожну функцію з метаданих, яка відкриває схему (§5.8)
    expect(renderMessage(d).hint).toContain(
      "a function named in the metadata (the set function of a scope kind, the values function of a dimension, the handler of a subscription)"
    )
  })

  it("plan.policy-function-reachable names the second way out only for a membership of a group", () => {
    const params = {
      role: "app_login",
      functions: "sets.f",
      executeRoles: "feed",
      usageRoles: "pg_read_all_data",
      revoke: "REVOKE pg_read_all_data FROM readers GRANTED BY dba;",
    }
    const hint = (extra: Record<string, string>) =>
      renderMessage({
        code: "plan.policy-function-reachable",
        params: { ...params, ...extra },
      }).hint
    expect(hint({ groups: "readers" })).toContain(params.revoke)
    expect(hint({ groups: "readers" })).toContain(
      "take app_login out of readers"
    )
    expect(hint({})).not.toContain("app_login")
    expect(hint({})).not.toContain("undefined")
  })

  // REVOKE членства падає, коли член передав його далі, а вихід із групи не
  // забирає прямий грант: без цих речень порада не веде до кінця.
  it("plan.policy-function-reachable tells what to do with dependent and direct grants", () => {
    const { hint } = renderMessage({
      code: "plan.policy-function-reachable",
      params: {
        role: "app_login",
        functions: "sets.f",
        executeRoles: "feed",
        usageRoles: "pg_read_all_data",
        revoke: "REVOKE pg_read_all_data FROM readers;",
        groups: "readers",
      },
    })
    expect(hint).toContain("dependent privileges exist")
    expect(hint).toContain("CASCADE")
    expect(hint).toContain("revoke that grant too")
  })

  // Порада мусить бути правдивою для кожного, кого кличуть: функція політики,
  // функція, що сама її кличе, процедура чи агрегат, решта.
  it("sql.closed-function-call names a way out for each called function and the builtin", () => {
    const hint = (extra: Record<string, string> = {}) =>
      renderMessage(
        diagnostic("sql.closed-function-call", "a.sql", "", {
          ...extra,
          schema: "sets",
          name: "f",
          function: "sets.f",
          unit: "function:public.w()",
          line: 3,
        })
      ).hint
    for (const part of [
      "moving the policy function does not help",
      "calls a policy function, first move the shared logic out",
      "move the policy functions to a schema of their own",
      "with callers: []",
      "a procedure or an aggregate cannot be declared",
    ])
      expect(hint()).toContain(part)
    expect(hint()).not.toContain("pg_catalog")
    expect(hint({ bare: "builtin" })).toContain(
      "write pg_catalog.f if you mean the builtin"
    )
    expect(hint()).not.toContain("search_path")
  })

  it("sql.policy-helper-correlated opens with the broken condition and hints only at the named reasons", () => {
    const of = (reason: string, also?: string) =>
      renderMessage(
        diagnostic("sql.policy-helper-correlated", "a.sql", "", {
          schema: "public",
          name: "f",
          function: "public.f",
          reason,
          ...(also === undefined ? {} : { also, detail: also }),
          line: 3,
        })
      )
    const one = of("parameters")
    expect(one.message.split(". ")[0]).toBe(
      "Function public.f cannot serve the policy that calls it: it takes parameters"
    )
    expect(one.hint).toContain("RETURNS SETOF uuid")
    expect(one.hint).not.toContain("A schema is opened by")
    expect(one.hint).not.toContain("WITH CHECK")
    // Друга причина тієї ж функції дістає своє виправлення одразу
    const two = of("parameters", "language,openSchema")
    expect(two.hint).toContain("A schema is opened by")
    expect(two.hint!.split("RETURNS SETOF uuid")).toHaveLength(2)
  })

  it("sql.policy-helper-correlated checkOwnKey names both fixes of a new-row check and refuses a constant", () => {
    // Виправлення checkOwnKey — атом над носієм чи прив'язка до актора, не константа (спека декларацій функцій §5.8).
    const d = diagnostic("sql.policy-helper-correlated", "a.sql", "", {
      schema: "public",
      name: "f",
      function: "public.f",
      reason: "checkOwnKey",
      line: 3,
    })
    const hint = renderMessage(d).hint!.toLowerCase()
    expect(hint).toContain("<reference column> in (select <schema>.g())")
    expect(hint).toContain("<owner column> = <actor function>")
    expect(hint).toContain("never a constant")
    expect(hint).toContain("names the tenant")
    expect(hint).toContain("declare a foreign key on it")
  })

  it("renders every fill problem of promote.expression-invalid as a sentence", () => {
    const reasons = [
      "noKey",
      "syntax",
      "subquery",
      "aggregate",
      "foreignTable",
      "multipleTargets",
      "multipleStatements",
      "setReturning",
      "volatile",
      "unknownFunction",
      "unqualifiedFunction",
      "castToTime",
      "specialTimeLiteral",
      "nondeterministicWindow",
      "unknownColumn",
    ]
    const messages = reasons.map((reason) => {
      const { message } = renderMessage(
        diagnostic("promote.expression-invalid", "", "", {
          at: "/fill/0/expression",
          expression: "x",
          reason,
        })
      )
      expect(message, `${reason}`).not.toMatch(new RegExp(`: ${reason}$`))
      return message
    })
    expect(new Set(messages).size).toBe(reasons.length)
  })

  // Збій `ALTER TABLE` на тригері — не проблема даних, а запис (спека
  // промоції §7.2) іде під закріпленим `search_path`
  it("apply.permission-required names the wider right, the rule and the exact --allow", () => {
    const code = "apply.permission-required" as const
    const access = "grants EXECUTE on function app.f(integer) to public"
    const allow = "access:function:app.f"
    const wide = renderMessage({
      code,
      params: { items: `s1, ${allow}`, access, allow },
    })
    expect(wide.message).toContain(access)
    expect(wide.message).toContain("Rule: ")
    expect(wide.hint).toContain(`--allow '${allow}'`)
    // `--allow` ділить за комою, тож токен із комою — лише списком MCP
    const listed = '["access:app.\\"a,b\\""]'
    const comma = renderMessage({
      code,
      params: { items: 'access:app."a,b"', access, allowList: listed },
    })
    expect(comma.hint).toContain(listed)
    expect(comma.hint).toContain("MCP")
    expect(comma.hint).not.toContain("--allow '")
    const plain = renderMessage({ code, params: { items: "s1" } })
    expect(plain.message).not.toContain("undefined")
    expect(plain.message).not.toContain("Rule: ")
    expect(plain.hint).not.toContain("--allow")
  })

  it("chooses the hint of apply.data-step-failed by the statement", () => {
    const hint = (params: Record<string, string>) =>
      renderMessage(
        diagnostic("apply.data-step-failed", "", "", {
          table: "app.u",
          steps: "d1",
          sqlstate: "55006",
          error: "e",
          ...params,
        })
      ).hint
    const write = (statement: string) => ({ phase: "write", statement })
    for (const statement of ["trigger-disable", "trigger-enable"]) {
      expect(hint(write(statement))).toMatch(/not a data problem/)
      expect(hint(write(statement))).not.toMatch(/Fix the data/)
    }
    expect(hint(write("update"))).toMatch(/Fix the data.*search_path/s)
    expect(hint({ phase: "compute" })).not.toMatch(/search_path/)
    // Текст повідомлення теж називає перемикання тригерів, а не запис
    expect(
      renderMessage(
        diagnostic("apply.data-step-failed", "", "", {
          ...write("trigger-enable"),
          table: "app.u",
          steps: "d1",
          sqlstate: "55006",
          error: "e",
        })
      ).message
    ).toMatch(/^Enabling the user triggers of app\.u/)
  })

  // Тип, якого план не називає, не лікується «спершу зміною типу»
  it("gives the unparsed type of a data step its own hint", () => {
    const hint = (detail: string) =>
      renderMessage(
        diagnostic("plan.promotion-unsupported", "", "", {
          reason: "dataStepType",
          detail,
        })
      ).hint
    expect(hint("unparsed")).not.toBe(hint("missing"))
    expect(hint("unparsed")).not.toBe(hint("cast"))
    expect(hint("unparsed")).toMatch(/a type the plan can name/)
    expect(hint("missing")).toMatch(/Apply the change of the type first/)
  })

  // Правило `UPDATE` — своя причина й порада (спека промоції §4)
  it("renders the rewrite rule detail of dataStepTable", () => {
    const text = (detail: string | undefined) =>
      renderMessage(
        diagnostic("plan.promotion-unsupported", "", "", {
          reason: "dataStepTable",
          ...(detail === undefined ? {} : { detail }),
        })
      )
    expect(text("rule").message).toMatch(/UPDATE/)
    expect(text("rule").hint).toMatch(/UPDATE/)
    expect(text(undefined).message).not.toMatch(/UPDATE/)
  })

  // Ключ з-поза межі плану (спека промоції §8.1): причина, два виходи й готовий SQL
  it.each([
    { held: "unique", why: "the unique rule under it" },
    { held: "primaryKey", why: "the primary key under it" },
  ])("names the outside key that blocks the move: $held", ({ held, why }) => {
    const sql = "ALTER TABLE crm.orders DROP CONSTRAINT k_order;"
    const { message, hint } = renderMessage(
      diagnostic("plan.promotion-unsupported", "", "", {
        reason: "outsideKey",
        table: "crm.orders",
        key: "k_order",
        references: "app.goods",
        columns: "code",
        held,
        sql,
      })
    )
    expect(message).toContain(
      "Foreign key k_order of crm.orders stands on app.goods (code)"
    )
    expect(message).toContain(why)
    expect(hint).toContain("Describe crm.orders in the metadata")
    expect(hint).toContain(sql)
    expect(`${message} ${hint}`).not.toContain("undefined")
  })

  it("names the array of a domain and the type that lets the move go", () => {
    const sql = "ALTER TABLE app.goods ALTER COLUMN words TYPE text[];"
    const { message, hint } = renderMessage(
      diagnostic("plan.promotion-unsupported", "", "", {
        reason: "domainArray",
        table: "app.goods",
        column: "words",
        domain: "app.word",
        type: "text[]",
        sql,
      })
    )
    expect(message).toContain(
      "Column words of app.goods in the moved group is an array of the domain app.word"
    )
    expect(hint).toContain('set its pgType to "text[]" in the CustomTable')
    expect(hint).toContain(sql)
    expect(`${message} ${hint}`).not.toContain("undefined")
  })

  it("names the reader of a domain column and the way out", () => {
    const { message, hint } = renderMessage(
      diagnostic("plan.promotion-unsupported", "", "", {
        reason: "domainReader",
        object: "view app.v",
        columns: "app.goods.code",
        sql: "DROP VIEW app.v;",
      })
    )
    expect(message).toContain(
      "view app.v reads app.goods.code of the moved group"
    )
    expect(hint).toContain("with a separate apply")
    expect(hint).toContain("DROP VIEW app.v;")
    expect(`${message} ${hint}`).not.toContain("undefined")
  })

  it("plan.rename-not-realized speaks of the record only without a group", () => {
    const text = (group?: string) => {
      const { message, hint } = renderMessage(
        diagnostic("plan.rename-not-realized", "", "", {
          objects: "app.good",
          ...(group === undefined ? {} : { group }),
        })
      )
      return `${message} ${hint}`
    }
    expect(text("yes")).toMatch(/moved group keeps: app\.good/)
    expect(text("yes")).not.toMatch(/record/)
    expect(text()).toMatch(/the record and the desired state disagree/)
  })

  it("sql.generated-grant names the object and points to fix", () => {
    const d = diagnostic("sql.generated-grant", "sql/public/g.sql", "", {
      identity: "grant:grant:function:public.my_orgs():simetra_anon:execute",
      line: 1,
      object: "public.my_orgs()",
    })
    expect(d.message).toBe(
      "Privileges on public.my_orgs() are generated from the metadata; this statement contradicts them"
    )
    expect(d.hint).toBe(
      "Remove the statement; simetra fix removes it when every target belongs to the platform — a statement that also names other objects is split by hand. An external role gets EXECUTE on a policy function from TO of the calling policy, and may be granted a declared function only when its declaration has the caller user and a check."
    )
  })

  it.each([
    { form: "policy", subject: "Verbatim policy" },
    { form: "trigger", subject: "Verbatim trigger" },
  ])(
    "sql.kind-table-verbatim names the $form and its kind table",
    ({ form, subject }) => {
      const d = diagnostic("sql.kind-table-verbatim", "sql/public/x.sql", "", {
        identity: `${form}:public.task.p`,
        table: "public.task",
        form,
        line: 3,
      })
      expect(d.message).toBe(
        `${subject} ${form}:public.task.p at line 3 is on public.task, a table of a kind`
      )
      // Підказка веде до тієї самої заміни, що й модуль виду: політика —
      // права, тригер — підписка.
      expect(d.hint).toContain(
        form === "policy" ? "Row access is declared" : "EventSubscription"
      )
    }
  )

  it.each([
    { form: "policy", subject: "Verbatim policy" },
    { form: "trigger", subject: "Verbatim trigger" },
  ])(
    "sql.kind-table-verbatim names the identity source for a $form on it",
    ({ form, subject }) => {
      const d = diagnostic("sql.kind-table-verbatim", "sql/public/x.sql", "", {
        identity: `${form}:better_auth."user".p`,
        table: "better_auth.user",
        form,
        line: 3,
      })
      expect(d.message).toBe(
        `${subject} ${form}:better_auth."user".p at line 3 is on better_auth.user, the identity source of the database provider`
      )
    }
  )

  it("sql.kind-table-verbatim says an unqualified name was resolved fail-closed", () => {
    const d = diagnostic("sql.kind-table-verbatim", "sql/public/x.sql", "", {
      identity: "grant:identities:INSERT",
      table: "simetra.identities",
      form: "grant",
      roles: "simetra_user",
      line: 1,
      unqualified: "yes",
    })
    expect(d.message).toContain("the name has no schema")
    expect(d.hint).toContain("qualify the name with that schema")
    const q = diagnostic("sql.kind-table-verbatim", "sql/public/x.sql", "", {
      identity: "grant:x",
      table: "simetra.identities",
      form: "grant",
      roles: "simetra_user",
      line: 1,
    })
    expect(q.message).not.toContain("no schema")
  })

  it("sql.kind-table-verbatim names the unit, not a function, for a sequence call outside a function", () => {
    const d = diagnostic("sql.kind-table-verbatim", "sql/public/x.sql", "", {
      identity: "view:public.v",
      table: "simetra.row_version",
      form: "sequence",
      statement: "nextval",
      line: 3,
    })
    expect(d.message).toBe(
      "Unit view:public.v at line 3 calls nextval on simetra.row_version, a sequence of the platform"
    )
  })

  it("sql.kind-table-verbatim on an unqualified sequence asks to qualify it, not «of the platform»", () => {
    const d = diagnostic("sql.kind-table-verbatim", "sql/public/x.sql", "", {
      identity: "view:public.v",
      table: "ledger_id_seq",
      form: "sequence",
      statement: "nextval",
      line: 3,
      unqualified: "yes",
    })
    expect(d.message).toBe(
      "Unit view:public.v at line 3 calls nextval on the sequence ledger_id_seq (the name has no schema, so it is resolved fail-closed)"
    )
    expect(d.hint).toContain("qualified by their schema")
    expect(d.hint).toContain("qualify the name with that schema")
  })

  it("sql.kind-table-verbatim names the function and the statement of a body", () => {
    const d = diagnostic("sql.kind-table-verbatim", "sql/public/x.sql", "", {
      identity: "function:public.f()",
      function: "public.f",
      table: "public.task",
      form: "functionBody",
      statement: "InsertStmt",
      line: 3,
    })
    expect(d.message).toBe(
      "Function public.f at line 3 runs InsertStmt on public.task, a table of a kind"
    )
    // Підказка називає, хто пише таблицю виду, а не заміну політики чи тригера.
    expect(d.hint).toContain("Only the platform writes a table of a kind")
  })

  it.each([
    { statement: "AlterDatabaseSetStmt", text: "runs AlterDatabaseSetStmt" },
    {
      statement: "nonLiteralExecute",
      text: "runs EXECUTE of a non-literal text",
    },
    {
      statement: "dynamicText",
      text: "calls a function that executes SQL text",
    },
    { statement: "language", text: "is written in a language" },
    { statement: "unread", text: "has a part the compiler could not read" },
    { statement: "longText", text: "too long for the compiler to read" },
  ])(
    "sql.function-body-statement gives $statement its own text",
    ({ statement, text }) => {
      const d = diagnostic(
        "sql.function-body-statement",
        "sql/public/x.sql",
        "",
        {
          function: "public.f",
          statement,
          line: 3,
        }
      )
      expect(d.message).toContain(text)
    }
  )

  it("rights.extent-unsupported names the extents a catalog role fixes", () => {
    const d = diagnostic("rights.extent-unsupported", "roles/R.meta.json", "", {
      object: "PersonalVariants",
      extent: "any",
      roleExtents: "own",
    })
    expect(d.message).toBe(
      'PersonalVariants has no extent "any": its catalog role fixes the extents to own'
    )
    expect(d.hint).toBe("Set extent of the entry to own.")
  })

  it.each<Record<"problem" | "fix", string> & { params: DiagnosticParams }>([
    {
      params: { key: "access" },
      problem: 'cannot have "access"',
      fix: 'Remove "access", even with an empty value',
    },
    {
      params: { key: "scope", expected: "none" },
      problem: 'must have scope "none"',
      fix: 'Set scope to "none"',
    },
  ])(
    "catalog.role-file-key names the fix of $params.key",
    ({ params, problem, fix }) => {
      const d = diagnostic("catalog.role-file-key", "x.meta.json", "", {
        name: "PersonalVariants",
        role: "personalVariants",
        allowed: "id, name",
        ...params,
      })
      expect(d.message).toBe(
        `Catalog "PersonalVariants" with role personalVariants ${problem}`
      )
      expect(d.hint).toContain("allows only the keys id, name")
      expect(d.hint).toContain(fix)
    }
  )

  it.each([
    {
      params: { feature: "trackAuthor" },
      way: "or remove the field.",
    },
    {
      params: { feature: "role personalVariants", role: "personalVariants" },
      way: "or remove this catalog or its role.",
    },
  ])(
    "users.catalog-missing names the fix of $params.feature",
    ({ params, way }) => {
      const d = diagnostic("users.catalog-missing", "x.meta.json", "", {
        kind: "Catalog",
        name: "X",
        ...(params as DiagnosticParams),
      })
      expect(d.hint).toBe(`Add a catalog with role users, ${way}`)
    }
  )

  it("rights.role-grant-missing gives the ready entry and names deny", () => {
    const entry = '{"grant":{}}'
    const d = diagnostic("rights.role-grant-missing", "x.meta.json", "/role", {
      object: "PersonalVariants",
      role: "personalVariants",
      actions: "read, create",
      extent: "own",
      entry,
    })
    expect(d.message).toContain("read, create with extent own")
    expect(d.hint).toContain(entry)
    expect(d.hint).toContain("deny")
    expect(d.hint).toContain("everyUser")
  })

  it.each<{ params: Record<string, string>; text: string }>([
    {
      params: { form: "set", setting: "statement_timeout" },
      text: "runs SET statement_timeout without LOCAL",
    },
    { params: { form: "reset" }, text: "runs RESET ALL" },
    {
      params: { form: "reset", setting: "lock_timeout" },
      text: "runs RESET lock_timeout",
    },
    {
      params: { form: "setConfig", setting: "lock_timeout" },
      text: "calls set_config('lock_timeout', …) without the literal true",
    },
  ])(
    "sql.function-body-session-setting gives $params.form its own text",
    ({ params, text }) => {
      const d = diagnostic(
        "sql.function-body-session-setting",
        "sql/public/x.sql",
        "",
        { function: "public.f", ...params, line: 3 }
      )
      expect(d.message).toContain(text)
    }
  )

  it.each([
    {
      file: "sql/public/x.sql",
      pointer: "",
      params: {
        unit: "view:public.v",
        call: "query_to_xml",
        line: 2,
      } as DiagnosticParams,
      message:
        "view:public.v at line 2 calls query_to_xml, a function an expression may not call",
    },
    // Вираз метаданих прийнятої таблиці: місце — вказівник поля, без рядка.
    {
      file: "custom-tables/Log/Log.meta.json",
      pointer: "/columns/0/default",
      params: {
        unit: "public.log",
        call: "pg_catalog.set_config",
      } as DiagnosticParams,
      message:
        "public.log calls pg_catalog.set_config, a function an expression may not call",
    },
  ])(
    "sql.expression-call-not-allowed: $message",
    ({ file, pointer, params, message }) => {
      const d = diagnostic(
        "sql.expression-call-not-allowed",
        file,
        pointer,
        params
      )
      expect(d.message).toBe(message)
    }
  )

  it.each([
    { level: "org", scope: "org" },
    { level: "global", scope: "none" },
  ])(
    "rights.system-catalog-missing on the $level level hints simetra create",
    ({ level, scope }) => {
      const d = diagnostic("rights.system-catalog-missing", "", "", {
        level,
        missing: "roleAssignments",
      })
      const command = `simetra create '{"kind":"Catalog","name":"<Name>","data":{"role":"roleAssignments","scope":"${scope}"}}'`
      expect(d.hint).toContain(command)
    }
  )

  it("rights.adopted-source-writes names the write boundary of the source", () => {
    const d = diagnostic("rights.adopted-source-writes", "", "", {
      source: "grants",
    })
    expect(d.severity).toBe("warning")
    expect(d.message).toBe(
      'The platform only reads the adopted source "grants": the paths that write it belong to the application, and the rights safeguards do not apply to them until the rights tables are promoted'
    )
  })

  it.each([
    ["rights.source-member-key", { source: "members", table: "Membership" }],
    ["rights.source-member-unique", { source: "members", table: "Membership" }],
    [
      "rights.source-column-type",
      { source: "grants", column: "memberId", expected: "UUID" },
    ],
  ] as const)("%s is an error that names its parameters", (code, params) => {
    const d = diagnostic(code, "", "", params)
    expect(d.severity).toBe("error")
    for (const value of Object.values(params)) {
      expect(d.message).toContain(value)
    }
  })

  it.each([
    ["rights.source-where", ["type", "literal", "shared"]],
    ["rights.source-role-key", ["primaryKey", "ambiguous"]],
    [
      "rights.source-scope-column",
      ["scope", "column", "level", "missing", "rootForeignKey", "rootKey"],
    ],
  ] as const)(
    "%s gives every reason its own text and hint",
    (code, reasons) => {
      expect(diagnostic(code, "", "", { reason: reasons[0] }).severity).toBe(
        "error"
      )
      const texts = reasons.map((reason) =>
        renderMessage(
          diagnostic(code, "", "", {
            source: "polyGrants",
            table: "SourceRole",
            column: "scopeType",
            reason,
          })
        )
      )
      for (const text of texts) expect(text.message).toContain("polyGrants")
      expect(new Set(texts.map((t) => t.message)).size).toBe(reasons.length)
      // Причини scope і column мають одну пораду — про скоуп-колонку таблиці.
      const hints = code === "rights.source-scope-column" ? 5 : reasons.length
      expect(new Set(texts.map((t) => t.hint)).size).toBe(hints)
    }
  )

  it.each([
    ["rights.root-creator-membership", { scopeKind: "org" }, "error"],
    ["rights.root-creator-set-function", { scopeKind: "org" }, "error"],
    ["rights.root-creator-assignments", { scopeKind: "org" }, "error"],
    [
      "rights.root-creator-assignment-required",
      { scopeKind: "org", catalog: "OrgRoleAssignments", attribute: "note" },
      "error",
    ],
    [
      "rights.root-creator-subscription",
      { source: "OrgMember", scopeKind: "org" },
      "error",
    ],
    [
      "rights.invitation-subscription",
      { source: "OrgMember", scopeKind: "org" },
      "error",
    ],
    ["rights.platform-action", { action: "acceptInvitation" }, "error"],
    ["rights.invitations-unused", {}, "warning"],
    ["rights.invitation-set-function", { scopeKind: "org" }, "error"],
    [
      "rights.invitation-issuer-dimension",
      { role: "RegionIssuer", catalog: "OrgMember", dimension: "region" },
      "warning",
    ],
    ["rights.root-create-author", { object: "Organization" }, "error"],
    [
      "rights.root-creator-no-admin",
      { role: "TenantOwner", scopeKind: "org" },
      "warning",
    ],
  ] as const)("%s names its parameters", (code, params, severity) => {
    const d = diagnostic(code, "", "", params)
    expect(d.severity).toBe(severity)
    for (const value of Object.values(params)) {
      expect(d.message).toContain(value)
    }
  })

  it("rights.grant-level explains the root create rule on a scope root", () => {
    const d = diagnostic("rights.grant-level", "", "", {
      object: "Organization",
      action: "create",
      level: "scope",
      role: "OrgMember",
      root: "true",
    })
    expect(d.message).toBe(
      'Role OrgMember cannot grant "create" on scope root Organization: only an explicit grant of a global or every-user role on the any or own extent gives create of a scope root, and a role of its scope kind gives the other actions'
    )
  })

  it("rights.scope-without-membership names the container when there is one", () => {
    const d = diagnostic("rights.scope-without-membership", "", "", {
      scopeKind: "team",
      container: "Squad",
    })
    expect(d.message).toBe(
      'Container Squad lives in scope kind "team", which has no membership'
    )
  })

  it("plan.provider-trigger-taken names the trigger and the provider table", () => {
    const d = diagnostic("plan.provider-trigger-taken", "", "", {
      trigger: "audit_x",
      table: "better_auth.user",
    })
    expect(d.message).toBe(
      "Trigger audit_x on better_auth.user already exists and was not created by Simetra; the generated trigger would silently replace it"
    )
    expect(d.hint).toBe(
      "No plan was written. Rename the existing trigger (ALTER TRIGGER … RENAME TO …): it keeps working under the new name. For a subscription, another physicalName also works."
    )
  })

  it("plan.update-of-narrowed names the trigger, the table and the columns", () => {
    const d = diagnostic("plan.update-of-narrowed", "", "", {
      trigger: "items_price",
      table: "app.items",
      columns: "price, qty",
    })
    expect(d.message).toBe(
      "Trigger items_price on app.items fired on UPDATE OF price, qty; the subscription fires only when a value actually changes"
    )
    expect(d.hint).toBe(
      "Review the handler: an UPDATE that writes the current values into these columns no longer runs it."
    )
  })

  it.each([
    [
      "plan.rights-source-access",
      { tables: "public.membership, public.role_grant" },
    ],
    [
      "plan.rights-source-unknown-keys",
      { source: "grants", keys: "boss, chief", more: 3 },
    ],
    [
      "plan.rights-catalog-entry",
      { kind: "Catalog", name: "Membership", objectId: "m-1" },
    ],
    [
      "plan.kind-label-reused",
      {
        kind: "Catalog",
        name: "Offer",
        objectId: "o-2",
        label: "deal",
        previousKind: "Document",
        previousName: "Deal",
        previousId: "o-1",
      },
    ],
    [
      "plan.rights-orphans",
      { customRoles: "r1, d1", assignments: "a1", more: 3 },
    ],
    [
      "plan.deferred-exposed",
      {
        object: "app.f()",
        file: "sql/app/f.sql",
        line: 3,
        roles: "PUBLIC, reader",
        places: "app.f() -> app.g(): sql/app/f.sql:9 whole row",
      },
    ],
    [
      "plan.deferred-read",
      { count: 2, places: "app.g(): sql/app/f.sql:9 whole row" },
    ],
  ] as const)("%s names its parameters", (code, params) => {
    const d = diagnostic(code, "", "", params)
    for (const value of Object.values(params)) {
      expect(d.message).toContain(String(value))
    }
  })

  it.each([
    ["maintenance.model-mismatch", { applied: "h1", compiled: "h2" }],
    ["maintenance.unknown-role", { role: "Admin" }],
    ["maintenance.role-level", { role: "Admin", expected: "global" }],
    ["maintenance.role-ambiguous", { roles: "Admin, Owner" }],
    ["maintenance.unknown-scope-kind", { scopeKind: "org" }],
    ["maintenance.no-catalog", { level: "global" }],
    ["maintenance.scope-missing", { scope: "s1" }],
    ["maintenance.unknown-user", { user: "u1" }],
    ["maintenance.busy", {}],
    ["maintenance.not-first", {}],
    ["maintenance.holder-exists", { level: "scope:org" }],
    ["maintenance.not-effective", { user: "u1" }],
    ["maintenance.invalid-member", { path: "title" }],
    ["maintenance.member-required", { attribute: "title" }],
    ["maintenance.refused", { reason: "denied" }],
    ["maintenance.outcome-unknown", {}],
    ["maintenance.not-development", {}],
    ["maintenance.member-exists", { user: "u1" }],
    ["maintenance.service-user", { user: "u1" }],
  ] as const)("%s names its parameters", (code, params) => {
    const d = diagnostic(code, "", "", params)
    expect(d.severity).toBe("error")
    expect(d.hint).toBeDefined()
    for (const value of Object.values(params)) {
      expect(d.message).toContain(String(value))
    }
  })

  it("plan.rights-source-unknown-keys omits the rest when there is none", () => {
    const d = diagnostic("plan.rights-source-unknown-keys", "", "", {
      source: "grants",
      keys: "boss",
      more: 0,
    })
    expect(d.message).not.toContain("0")
  })

  it("sql.domain-check-not-allowed names the domain, the construct and the chain", () => {
    const message = renderMessage(
      diagnostic("sql.domain-check-not-allowed", "a.sql", "", {
        domain: "public.d",
        chain: "public.d → public.log_it",
        construct: "language",
        line: 2,
      })
    ).message
    expect(message).toContain("public.d → public.log_it")
    // Конструкція — текстом судді голів, а не сирим ідентифікатором.
    expect(message).not.toMatch(/runs language/)
  })

  it.each<{ params: DiagnosticParams; text: string }>([
    { params: { extension: "pgcrypto" }, text: "without SCHEMA" },
    {
      params: { extension: "pgcrypto", schema: "public" },
      text: "in schema public",
    },
  ])("sql.debt-extension-schema: $text", ({ params, text }) => {
    const d = diagnostic("sql.debt-extension-schema", "a.sql", "", params)
    expect(d.severity).toBe("error")
    expect(d.message).toContain(text)
    expect(d.message).not.toContain("undefined")
  })

  it("promote.cascade-to-restrict names the foreign key and the consequence", () => {
    const d = diagnostic("promote.cascade-to-restrict", "a.meta.json", "", {
      table: "app.contacts",
      foreignKey: "contacts_fk",
      columns: "counterparty_id",
      action: "cascade",
    })
    expect(d.severity).toBe("warning")
    expect(d.message).toContain("app.contacts")
    expect(d.message).toContain("contacts_fk")
    expect(d.message).toContain("counterparty_id")
    expect(d.message).toContain("TypeScript hook")
  })
})

describe("introspect.definer-* codes", () => {
  // Серйозність за спекою декларацій функцій §5.7
  it.each([
    ["introspect.definer-check-unknown", "warning"],
    ["introspect.execute-narrowed", "warning"],
    ["introspect.definer-platform-form-candidate", "warning"],
    ["introspect.definer-foreign-grant", "error"],
    ["introspect.definer-callers-drift", "error"],
    ["introspect.definer-acl-changed", "error"],
  ] as const)("%s is a %s with a hint", (code, severity) => {
    const d = diagnostic(code, "f.sql", "", PARAMS)
    expect(d.severity).toBe(severity)
    expect(isRepairError(d)).toBe(false)
    expect(MESSAGES[code].hint, code).toBeDefined()
  })
})

describe("report.formula-scale", () => {
  it("tells its three causes apart", () => {
    const entry = MESSAGES["report.formula-scale"]
    const limit = entry.message({ field: "scale" })
    const component = entry.message({ component: "raw" })
    expect(limit).toContain("30")
    expect(component).toContain('"raw"')
    expect(new Set([limit, component, entry.message({})]).size).toBe(3)
  })
})
