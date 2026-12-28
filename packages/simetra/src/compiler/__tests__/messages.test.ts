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
  localize,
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
import { pinnedSettingsClause } from "../sql/head-settings"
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
  it("every rule has en and uk", () => {
    for (const code of ALL_RULES) {
      const entry = MESSAGES[code]
      expect(entry, code).toBeDefined()
      expect(entry.en(PARAMS).trim(), `${code} en`).not.toBe("")
      expect(entry.uk(PARAMS).trim(), `${code} uk`).not.toBe("")
      if (entry.hint !== undefined) {
        for (const locale of ["en", "uk"] as const) {
          const hint = entry.hint[locale]
          const text = typeof hint === "string" ? hint : hint(PARAMS)
          expect(text.trim(), `${code} hint ${locale}`).not.toBe("")
        }
      }
    }
  })

  // `${…}` у звичайному рядку людина побачила б дослівно, замість значення.
  // Гілки, яких ці параметри не вмикають, тримає лінт
  // (`no-template-curly-in-string`)
  it("no text shows an unfilled placeholder", () => {
    const shown = ALL_RULES.flatMap((code) => {
      const { en, uk, hint } = MESSAGES[code]
      return [en, uk, hint?.en, hint?.uk].flatMap((text) => {
        const composed = typeof text === "function" ? text(PARAMS) : text
        return composed?.includes("${") === true ? [code] : []
      })
    })
    expect(shown).toEqual([])
  })

  it.each(["en", "uk"] as const)(
    "plan.folder-item-parent with folders gives the query of the rows (%s)",
    (locale) => {
      const hint = MESSAGES["plan.folder-item-parent"].hint![locale]
      if (typeof hint === "string") throw new Error("the hint has no params")
      expect(hint({ folder: "is_folder", show: "SELECT 1" })).toContain(
        "SELECT 1"
      )
    }
  )

  // Базі з libc чи правилами ICU не допоможе жодне значення поля: порада
  // змінити його повернула б ту саму відмову
  it.each(["plan.database-locale", "roles.database-locale"] as const)(
    "%s advises to change sortLanguage only for a language the database has",
    (code) => {
      for (const locale of ["en", "uk"] as const) {
        const hint = MESSAGES[code].hint![locale]
        if (typeof hint === "string") throw new Error("the hint has no params")
        expect(hint({ databaseLanguage: "uk" })).toContain('"uk"')
        expect(hint({})).not.toContain("sortLanguage")
      }
    }
  )

  // Звіт іншого формату лагодить лише нова репетиція: відмова це й каже
  it.each([
    ["en", "Rehearse this plan again on a copy"],
    ["uk", "Відрепетируйте цей план знову на копії"],
  ] as const)(
    "apply.rehearsal-stale for another format names the action (%s)",
    (locale, action) => {
      const entry = MESSAGES["apply.rehearsal-stale"]
      const hint = entry.hint![locale]
      expect(typeof hint === "string" ? hint : hint({})).toContain(action)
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
    for (const locale of ["en", "uk"] as const) {
      const { message, hint } = localize(
        { code: "plan.foreign-function-executable", params },
        locale
      )
      expect(message).toContain(params.objects)
      expect(hint?.split("\n")).toHaveLength(3)
      expect(hint).toContain(params.grants)
      expect(hint).not.toContain("DROP")
    }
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
    for (const locale of ["en", "uk"] as const) {
      const { hint } = localize(
        { code: "plan.foreign-function-executable", params },
        locale
      )
      const lines = hint!.split("\n")
      for (const group of groups)
        expect(lines, locale).toContain(params[group as "casts"])
      // Готова команда видалення — лише для приведення: функцію видаляють словами
      expect(lines.filter((line) => line.includes("DROP"))).toEqual([
        params.casts,
      ])
    }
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
    expect(localize(row, "uk").message).toBe(
      "Рядок Gauge.lines може займати 5000000 байтів, понад бюджет відповіді 4194304"
    )
    const lazy = diagnostic("attribute.lazy-over-budget", "a.meta.json", "", {
      object: "Gauge",
      bytes: "5000000",
      budget: "4194304",
    })
    expect(lazy.severity).toBe("warning")
    expect(localize(lazy, "en").message).toBe(
      "Lazy attributes of Gauge may take 5000000 bytes together, over the response budget of 4194304"
    )
  })

  it("the catalog has no entries outside the rule lists", () => {
    expect(Object.keys(MESSAGES).sort()).toEqual([...ALL_RULES].sort())
  })

  it("a Ukrainian text differs from the English one", () => {
    // Копія англійського тексту в uk — ознака забутого перекладу.
    for (const code of ALL_RULES) {
      expect(MESSAGES[code].uk(PARAMS), code).not.toBe(
        MESSAGES[code].en(PARAMS)
      )
    }
  })

  it("file.schema gets the Zod Ukrainian text", async () => {
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        "catalogs/Item/Item.meta.json": { kind: "Catalog", name: 7 },
      })
    )
    const d = result.diagnostics.find((x) => x.code === "file.schema")
    expect(d?.message).toMatch(/^Invalid input/)
    expect(localize(d!, "uk").message).toMatch(/^Неправильн.*отримано число/)
  })

  it("physical.reserved-word does not claim a keyword must always be quoted", () => {
    // COL_NAME_KEYWORD (`position`) у ролі імені колонки лапок не потребує
    const entry = MESSAGES["physical.reserved-word"]
    const params = { name: "position" }
    expect(entry.en(params)).not.toMatch(/must be quoted/)
    expect(entry.en(params)).toBe(
      "Physical name position is a PostgreSQL keyword; some positions need it quoted"
    )
    expect(entry.uk(params)).toBe(
      "Фізичне ім'я position — ключове слово Postgres; на деяких позиціях його треба брати в лапки"
    )
  })

  it("the codes of the presentation block name the rule and the exact fix", () => {
    // Кожен рядок: код, параметри, і за локаллю — фрагменти повідомлення та
    // підказки, що називають саме правило й виправлення цього коду. Підказка
    // «для годиться» без цих слів червоніє.
    type Row = {
      code: RuleCode
      params: Record<string, string>
      en: { message: string[]; hint: string[] }
      uk: { message: string[]; hint: string[] }
    }
    const rows: Row[] = [
      {
        code: "condition.value-invalid",
        params: {},
        en: {
          message: ["isNull takes none", "1 to 200"],
          hint: ['"op": "isNull"', "a list for in"],
        },
        uk: {
          message: ["isNull не бере", "1–200"],
          hint: ['"op": "isNull"', "для in — список"],
        },
      },
      {
        code: "condition.limits",
        params: {},
        en: {
          message: ["8 levels", "64 nodes"],
          hint: ["Flatten nested and/or/not", "together with the shared ones"],
        },
        uk: {
          message: ["8 рівнів", "64 вузли"],
          hint: ["Сплющіть вкладені and/or/not", "разом зі спільними"],
        },
      },
      {
        code: "form.nesting",
        params: { parent: "group", child: "tab", expected: "group, field" },
        en: {
          message: ['type "tab"', "inside group"],
          hint: [
            "Allowed children of group: group, field",
            "A tab goes only into tabs",
          ],
        },
        uk: {
          message: ['типу "tab"', "усередині group"],
          hint: [
            "Дозволені діти group: group, field",
            "Вкладка (tab) лише в tabs",
          ],
        },
      },
      {
        code: "form.limits",
        params: {},
        en: {
          message: ["8 levels", "200 elements"],
          hint: ["Flatten nested groups", "component"],
        },
        uk: {
          message: ["8 рівнів", "200 елементів"],
          hint: ["Сплющіть вкладені групи", "компонент"],
        },
      },
      {
        code: "formLayer.limits",
        params: {},
        en: {
          message: ["200 operations", "50 keys", "1000 characters"],
          hint: ["differ from the base form"],
        },
        uk: {
          message: ["200 операцій", "50 ключів", "1000 символів"],
          hint: ["відрізняються від базової форми"],
        },
      },
      {
        code: "formLayer.add-source",
        params: {},
        en: {
          message: ["exactly one source"],
          hint: [
            "attribute",
            "relatedList",
            "component",
            "UUID of an InterfaceComponent",
          ],
        },
        uk: {
          message: ["рівно одне джерело"],
          hint: [
            "attribute",
            "relatedList",
            "component",
            "UUID об'єкта InterfaceComponent",
          ],
        },
      },
      {
        code: "interfaceCommand.target",
        params: {},
        en: {
          message: ["exactly one of action, handler and standard"],
          hint: [
            "handler (with optional requires and writes)",
            "placement and title are required",
          ],
        },
        uk: {
          message: ["рівно один з action, handler і standard"],
          hint: [
            "handler (з необов'язковими requires і writes)",
            "placement і title обов'язкові",
          ],
        },
      },
      {
        code: "interfaceCommand.mark",
        params: { action: "mark", expected: "required" },
        en: {
          message: ['"mark" goes both ways and needs mark'],
          hint: ['"mark": true', '"mark": false'],
        },
        uk: {
          message: ['"mark" діє в обидва боки й потребує mark'],
          hint: ['"mark": true', '"mark": false'],
        },
      },
      {
        code: "interfaceCommand.mark",
        params: { action: "create", expected: "forbidden" },
        en: {
          message: ['"create" has one direction and takes no mark'],
          hint: ['Remove the "mark" key'],
        },
        uk: {
          message: ['"create" діє в один бік і не бере mark'],
          hint: ['Приберіть ключ "mark"'],
        },
      },
      {
        code: "interface.name-duplicate",
        params: { name: "save", expected: "duplicate" },
        en: {
          message: ['"save" is declared twice'],
          hint: ["unique within their array", "remove the repeated entry"],
        },
        uk: {
          message: ['"save" оголошено двічі'],
          hint: ["унікальні в межах свого масиву", "приберіть повторний запис"],
        },
      },
      {
        code: "interface.name-duplicate",
        params: { name: "table", expected: "built-in" },
        en: {
          message: ['"table" is built in'],
          hint: ['Remove "table" from interface.listViews'],
        },
        uk: {
          message: ['"table" вбудований'],
          hint: ['Приберіть "table" з interface.listViews'],
        },
      },
      {
        code: "form.element-duplicate",
        params: {
          element: "field",
          attribute: "total",
          first: "/a/0",
          at: "/a/1",
        },
        en: {
          message: ['Attribute "total" already has a field', "/a/0", "/a/1"],
          hint: [
            "by the id of the model element",
            "remove the repeated element",
          ],
        },
        uk: {
          message: ['Реквізит "total" уже має поле', "/a/0", "/a/1"],
          hint: ["за id елемента моделі", "приберіть повторний елемент"],
        },
      },
      {
        code: "form.element-duplicate",
        params: {
          element: "table",
          attribute: "goods",
          first: "/a/0",
          at: "/a/1",
        },
        en: {
          message: ['Tabular section "goods" already has a table'],
          hint: ["one tabular section has one table"],
        },
        uk: {
          message: ['Табличну частину "goods" уже показує table'],
          hint: ["однієї ТЧ"],
        },
      },
      {
        code: "form.standard-section-column",
        params: { section: "delta", name: "archetype" },
        en: {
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
        uk: {
          message: ['Колонку "archetype"', 'table "delta"', "стандартною"],
          hint: [
            "Колонки стандартної табличної частини не адресуються",
            'Приберіть елемент column з table "delta"',
          ],
        },
      },
      {
        code: "interface.target-kind",
        params: {
          role: "subsystem.nested",
          kind: "Catalog",
          name: "Item",
        },
        en: {
          message: ['Catalog "Item"', "an object of kind Subsystem"],
          hint: ["Name an object of kind Subsystem"],
        },
        uk: {
          message: ['Catalog "Item"', "об'єкт виду Subsystem"],
          hint: ["Назвіть: об'єкт виду Subsystem"],
        },
      },
      {
        code: "file.unknown-key",
        params: { key: "bogus", kind: "EventSubscription" },
        en: {
          message: ['Unknown key "bogus" in an EventSubscription file'],
          hint: ["remove it"],
        },
        uk: {
          message: ['Невідомий ключ "bogus" у файлі виду EventSubscription'],
          hint: ["приберіть"],
        },
      },
      {
        code: "interface.target-kind",
        params: {
          role: "subsystem.object",
          kind: "Enumeration",
          name: "Color",
        },
        en: {
          message: ["a subsystem shows only what a person can open"],
          hint: ["a catalog, a document, a report or a register"],
        },
        uk: {
          message: ["підсистема показує лише те, що людина може відкрити"],
          hint: ["довідник, документ, звіт або регістр"],
        },
      },
      {
        code: "form.required-missing",
        params: {
          kind: "Catalog",
          object: "Item",
          attribute: "title",
          requiredOn: "create",
        },
        en: {
          message: ['required attribute "title"', "required on create"],
          hint: ['"attribute": "title"', '"filledByCode": true'],
        },
        uk: {
          message: ['реквізиту "title"'],
          hint: ['"attribute": "title"', '"filledByCode": true'],
        },
      },
      {
        code: "form.required-missing",
        params: {
          kind: "Catalog",
          object: "Item",
          attribute: "date",
          builtIn: "yes",
        },
        en: { message: ['"date"'], hint: ['"attribute": "date"'] },
        uk: { message: ['"date"'], hint: ['"attribute": "date"'] },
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
          en: {
            message: ['"description"', "required on create"],
            hint: [
              '"descriptionRequired": false',
              "beforeWrite",
              "SQL handler",
              "fillCheck",
            ],
          },
          uk: {
            message: ['"description"', "при створенні"],
            hint: [
              '"descriptionRequired": false',
              "beforeWrite",
              "SQL-обробник",
              "fillCheck",
            ],
          },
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
        en: {
          message: ["every form of a document carries its date"],
          hint: ['"attribute": "date"'],
        },
        uk: {
          message: ["кожна форма документа несе його дату"],
          hint: ['"attribute": "date"'],
        },
      },
      {
        code: "form.required-missing",
        params: {
          kind: "Document",
          object: "Order",
          attribute: "reason",
          requiredOn: "posting",
        },
        en: {
          message: ["required on posting", "cannot post"],
          hint: ['"attribute": "reason"', '"filledByCode": true'],
        },
        uk: {
          message: ["при проведенні"],
          hint: ['"attribute": "reason"', '"filledByCode": true'],
        },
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
        en: {
          message: ['column of tabular section "lines"', "cannot post"],
          hint: ['"filledByCode": true', '"defaultValue"', '"readOnly"'],
        },
        uk: {
          message: ['табличної частини "lines"', "не проведе"],
          hint: ['"filledByCode": true', '"defaultValue"', '"readOnly"'],
        },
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
        en: {
          message: ["could not give or change the day"],
          hint: ['Remove "readOnly"'],
        },
        uk: {
          message: ["ні задати, ні змінити день"],
          hint: ['Приберіть "readOnly"'],
        },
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
        en: {
          message: ['"note" of Catalog "Link"', 'Catalog "Card"'],
          hint: ["Name one of: owner, card", "remove the element"],
        },
        uk: {
          message: ['"note" Catalog "Link"', 'Catalog "Card"'],
          hint: ["Назвіть один з: owner, card", "приберіть елемент"],
        },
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
        en: { message: ['"note"'], hint: ["has none: remove the element"] },
        uk: { message: ['"note"'], hint: ["немає: приберіть елемент"] },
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
        en: {
          message: [
            '"price" of InformationRegister "Prices"',
            "not a dimension",
          ],
          hint: ["by one of its dimensions", "Name one of: product"],
        },
        uk: {
          message: ['"price" InformationRegister "Prices"', "не вимір"],
          hint: ["за одним його виміром", "Назвіть один з: product"],
        },
      },
      {
        code: "form.related-list-register-unread",
        params: { kind: "InformationRegister", name: "Rates" },
        en: {
          message: ['InformationRegister "Rates"', "recorderTypes"],
          hint: ["recorderTypes", "remove the element"],
        },
        uk: {
          message: ['InformationRegister "Rates"', "recorderTypes"],
          hint: ["recorderTypes", "приберіть елемент"],
        },
      },
      {
        code: "form.slot-duplicate",
        params: { key: "side", first: "/a" },
        en: {
          message: ['"side" repeats', "/a"],
          hint: ["rename the key", "remove the element"],
        },
        uk: { message: ['"side" повторюється'], hint: ["перейменуйте ключ"] },
      },
      {
        code: "form.contribution-slot-unknown",
        params: {
          kind: "Catalog",
          object: "Item",
          slot: "foot",
          slots: "side",
        },
        en: {
          message: ['slot "foot"', 'Catalog "Item"'],
          hint: ["(side)", "remove the contribution"],
        },
        uk: { message: ['слот "foot"'], hint: ["(side)", "приберіть внесок"] },
      },
      {
        code: "form.contribution-slot-unknown",
        params: {
          kind: "Catalog",
          object: "Item",
          slot: "foot",
          declared: "no-form",
        },
        en: {
          message: ['slot "foot"'],
          hint: ["declare presentation.form", '"key": "foot"'],
        },
        uk: {
          message: ['слот "foot"'],
          hint: ["оголосіть presentation.form", '"key": "foot"'],
        },
      },
      {
        code: "form.pinned-conditional",
        params: {},
        en: {
          message: ["pinned: true and visibleWhen"],
          hint: ['remove "pinned" or "visibleWhen"'],
        },
        uk: { message: ["pinned: true"], hint: ['"pinned" або "visibleWhen"'] },
      },
      {
        code: "form.component-param-unknown",
        params: { component: "Panel", param: "tone", declared: "size" },
        en: {
          message: ['no parameter "tone"'],
          hint: ["(declared: size)", 'remove "tone"'],
        },
        uk: {
          message: ['параметра "tone"'],
          hint: ["(оголошені: size)", 'приберіть "tone"'],
        },
      },
      {
        code: "form.component-param-missing",
        params: { component: "Panel", param: "tone", type: "Integer" },
        en: {
          message: ['required parameter "tone"'],
          hint: ['Add "tone"', '"defaultValue"', '"required": false'],
        },
        uk: {
          message: ['параметру "tone"'],
          hint: ['"tone"', '"defaultValue"', '"required": false'],
        },
      },
      {
        code: "form.component-param-missing",
        params: {
          component: "Panel",
          param: "tone",
          type: "Bytes",
          literal: "none",
        },
        en: {
          message: ['"tone"'],
          hint: ["takes no literal", '"required": false'],
        },
        uk: {
          message: ['"tone"'],
          hint: ["літерала не приймає", '"required": false'],
        },
      },
      {
        code: "form.component-param-invalid",
        params: {
          component: "Panel",
          param: "tone",
          type: "Ref",
          values: "Red",
        },
        en: {
          message: ["does not fit its type Ref"],
          hint: ["enumeration (Red)"],
        },
        uk: { message: ["тип Ref"], hint: ["(Red)"] },
      },
      {
        code: "form.component-param-invalid",
        params: {
          component: "Panel",
          param: "tone",
          type: "Json",
          literal: "none",
        },
        en: {
          message: ["type Json"],
          hint: ["takes no literal", 'remove "tone"'],
        },
        uk: { message: ["тип Json"], hint: ['приберіть "tone"'] },
      },
      {
        code: "form.component-param-invalid",
        params: { component: "Panel", param: "tone", type: "Date" },
        en: { message: ["type Date"], hint: ["a value of type Date"] },
        uk: { message: ["тип Date"], hint: ["значення типу Date"] },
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
        en: {
          message: ['"markDeletion"', 'Catalog "Item"'],
          hint: [
            '"standard": "markDeletion"',
            '"mark": true',
            'remove the "id" key',
          ],
        },
        uk: {
          message: ['"markDeletion"'],
          hint: ['"standard": "markDeletion"', '"mark": true', 'ключ "id"'],
        },
      },
      {
        code: "interface.command-requires-unknown",
        params: {
          name: "post",
          kind: "Catalog",
          object: "Item",
          actions: "read, create",
        },
        en: {
          message: ['requires names "post"', 'Catalog "Item"'],
          hint: ["read, create", "customActions", 'remove "requires"'],
        },
        uk: {
          message: ['requires називає "post"'],
          hint: ["read, create", "customActions", 'приберіть "requires"'],
        },
      },
      {
        code: "interface.standard-command-unknown",
        params: {
          kind: "Catalog",
          object: "Item",
          command: '"standard": "post"',
          commands: '"standard": "create"',
        },
        en: {
          message: ['no standard command "standard": "post"'],
          hint: ["Remove this entry", '"standard": "create"'],
        },
        uk: {
          message: ['стандартної команди "standard": "post"'],
          hint: ["Приберіть запис", '"standard": "create"'],
        },
      },
      {
        code: "interface.standard-command-duplicate",
        params: {
          kind: "Catalog",
          object: "Item",
          command: '"standard": "update"',
          first: "/presentation/commands/0",
        },
        en: {
          message: ["declared twice"],
          hint: ["/presentation/commands/0", "remove this entry"],
        },
        uk: {
          message: ["оголошено двічі"],
          hint: ["/presentation/commands/0", "приберіть цей запис"],
        },
      },
      {
        code: "interface.subsystem-cycle",
        params: { cycle: '"A" → "B" → "A"' },
        en: {
          message: ['"A" → "B" → "A"', "cycle"],
          hint: ["type subsystem", "items"],
        },
        uk: {
          message: ['"A" → "B" → "A"', "по колу"],
          hint: ["типу subsystem", "items"],
        },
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
        en: {
          message: ['"abc"', "is removed", "show nothing"],
          hint: ['"removed"', "remove the item", "def"],
        },
        uk: {
          message: ['"abc"', "прибрано", "нічого не показав би"],
          hint: ['"removed"', "приберіть пункт", "def"],
        },
      },
      {
        code: "interface.subsystem-register-unread",
        params: { kind: "InformationRegister", name: "Rates" },
        en: {
          message: [
            'InformationRegister "Rates"',
            "not in the client catalog",
            "recorderTypes",
          ],
          hint: [
            "only a register the client catalog carries",
            "the item",
            "recorderTypes",
          ],
        },
        uk: {
          message: [
            'InformationRegister "Rates"',
            "немає в каталозі клієнта",
            "recorderTypes",
          ],
          hint: [
            "лише регістр, який є в каталозі клієнта",
            "пункт",
            "recorderTypes",
          ],
        },
      },
      {
        code: "interface.code-name-undeclared",
        params: { list: "pages", name: "stats", declared: "home" },
        en: {
          message: ['"stats"', "project.interface.pages"],
          hint: ["declared: home", "interface.pages in project.meta.json"],
        },
        uk: {
          message: ['"stats"', "project.interface.pages"],
          hint: ["оголошені: home", "interface.pages у project.meta.json"],
        },
      },
      {
        code: "file.unknown-key",
        params: { key: "bogus" },
        en: {
          message: ['Unknown key "bogus"'],
          hint: ["strict at every depth", "move the key", "remove it"],
        },
        uk: {
          message: ['Невідомий ключ "bogus"'],
          hint: ["строгі на будь-якій глибині", "перенесіть ключ", "приберіть"],
        },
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
        en: {
          message: ['"contains"', '"amount"'],
          hint: ["only to String and Text", "eq, ne"],
        },
        uk: {
          message: ['"contains"', '"amount"'],
          hint: ["на String і Text", "eq, ne"],
        },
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
        en: { message: ['lazy attribute "amount"'], hint: ['"load": "eager"'] },
        uk: {
          message: ['лінивий реквізит "amount"'],
          hint: ['"load": "eager"'],
        },
      },
      {
        code: "interface.condition-value",
        params: {
          kind: "Catalog",
          object: "Gauge",
          attribute: "amount",
          type: "Numeric",
        },
        en: {
          message: ["not of its type"],
          hint: ["Numeric and BigInt as a string"],
        },
        uk: { message: ["не його типу"], hint: ["Numeric і BigInt — рядком"] },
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
        en: { message: ["not of its type"], hint: ["(Low, High)"] },
        uk: { message: ["не його типу"], hint: ["(Low, High)"] },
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
        en: { message: ["not of its type"], hint: ['"op": "isNull"'] },
        uk: { message: ["не його типу"], hint: ['"op": "isNull"'] },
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
        en: {
          message: ['"note" (Text) of Catalog "Deal"', "holds no record key"],
          hint: ["Name one of: owner, party"],
        },
        uk: {
          message: ['"note" (Text) Catalog "Deal"', "ключа запису не несе"],
          hint: ["Назвіть один з: owner, party"],
        },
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
        en: { message: ['"note"'], hint: ["has none: remove the query"] },
        uk: { message: ['"note"'], hint: ["немає: приберіть запит"] },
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
        en: {
          message: ['"amount"', "has no order"],
          hint: ['remove this entry from "sort"'],
        },
        uk: {
          message: ["порядку не має"],
          hint: ['приберіть запис із "sort"'],
        },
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
        en: {
          message: ['cannot be grouped by "amount"'],
          hint: ['Remove "groupBy"'],
        },
        uk: {
          message: ['не групується за "amount"'],
          hint: ['Приберіть "groupBy"'],
        },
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
        en: { message: ['"eq"'], hint: ["only checked for presence"] },
        uk: { message: ['"eq"'], hint: ["лише на наявність"] },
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
        en: { message: ['"lt"'], hint: ["has no order"] },
        uk: { message: ['"lt"'], hint: ["порядку не має"] },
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
        en: { message: ["is lazy"], hint: ['remove this entry from "sort"'] },
        uk: { message: ["лінивий"], hint: ['приберіть запис із "sort"'] },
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
        en: {
          message: ['names the key "amount"'],
          hint: ['to the end of "sort"'],
        },
        uk: { message: ['називає ключ "amount"'], hint: ['у кінець "sort"'] },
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
        en: { message: ["more than 4"], hint: ["remove the extra entries"] },
        uk: { message: ["понад 4"], hint: ["приберіть зайві записи"] },
      },
    ]
    for (const row of rows) {
      const d = diagnostic(row.code, "a.meta.json", "/x", row.params)
      for (const locale of ["en", "uk"] as const) {
        const { message, hint } = localize(d, locale)
        for (const part of row[locale].message) {
          expect(message, `${row.code} ${locale} message`).toContain(part)
        }
        expect(hint, `${row.code} ${locale} hint`).toBeDefined()
        for (const part of row[locale].hint) {
          expect(hint, `${row.code} ${locale} hint`).toContain(part)
        }
      }
    }
  })

  it("saveMode.reopen-autosave states the rule and the fix in both locales", () => {
    const entry = MESSAGES["saveMode.reopen-autosave"]
    const params = { kind: "Document", object: "Invoice" }
    expect(entry.en(params)).toBe(
      'Document "Invoice" posts movements and has saveMode "autosave"'
    )
    for (const [locale, rule] of [
      ["en", "posts it again"],
      ["uk", "перепроводить"],
    ] as const) {
      const hint = entry.hint?.[locale]
      expect(hint, locale).toContain(rule)
      expect(hint, locale).toContain('saveMode: "explicit"')
    }
  })

  it("register.field-unique names the field, the rule and the fix in both locales", () => {
    for (const [locale, rule, fix] of [
      ["en", "Only the record key", "Remove unique"],
      ["uk", "лише його ключ", "Приберіть unique"],
    ] as const) {
      const { message, hint } = localize(
        diagnostic("register.field-unique", "a.meta.json", "", {
          name: "code",
          register: "Notes",
        }),
        locale
      )
      expect(message).toContain('"code"')
      expect(message).toContain('"Notes"')
      expect(hint).toContain(rule)
      expect(hint).toContain(fix)
    }
  })

  it("register.no-fields names the register, the rule and the fix in both locales", () => {
    for (const [locale, rule, fix] of [
      [
        "en",
        "needs at least one data column",
        "Add a dimension, a resource or an attribute",
      ],
      [
        "uk",
        "має хоча б одну колонку даних",
        "Додайте вимір, ресурс чи реквізит",
      ],
    ] as const) {
      const { message, hint } = localize(
        diagnostic("register.no-fields", "a.meta.json", "", { name: "Notes" }),
        locale
      )
      expect(message).toContain('"Notes"')
      expect(hint).toContain(rule)
      expect(hint).toContain(fix)
    }
  })

  it.each([
    ["en", "Grant the required action", "also removes append", "no operation"],
    ["uk", "Дайте й потрібну дію", "знімає й append", "Операції, яка пише"],
  ] as const)(
    "rights.requires-missing (%s) tells about the denial of append only for a record-set kernel",
    (locale, fix, denial, limit) => {
      const hintOf = (extra: Record<string, string>) =>
        localize(
          diagnostic("rights.requires-missing", "a.meta.json", "", {
            object: "Notes",
            action: "write",
            requires: "append",
            extent: "any",
            role: "Writer",
            ...extra,
          }),
          locale
        ).hint
      expect(hintOf({ kernel: "recordSet" })).toContain(fix)
      expect(hintOf({})).toContain(fix)
      expect(hintOf({ kernel: "recordSet" })).toContain(denial)
      expect(hintOf({})).not.toContain(denial)
      // Операція `write` є: підказка не каже, що грантом ніхто не скористається.
      expect(hintOf({ kernel: "recordSet" })).not.toContain(limit)
    }
  )

  describe("records in the way of a new register key", () => {
    const hintOf = (
      code: RuleCode,
      locale: "en" | "uk",
      params: Record<string, string>
    ) =>
      localize(
        diagnostic(code, "a.meta.json", "", {
          table: "app.price",
          rows: 2,
          periodicity: "Month",
          timezone: "UTC",
          column: "",
          step: 1,
          ...params,
        }),
        locale
      ).hint
    const SHOW = { show: "SELECT 1" }
    const SQL = { en: "SQL as the owner", uk: "SQL від власника бази" }
    const OPERATION = "runtime.run"
    const LIMIT = "operations.write"

    // `period` у `filter`: без нього `replace` зітре всю історію ключа.
    it.each([
      ["plan.register-period-untruncated", '"merge"'],
      ["apply.register-period-untruncated", '"merge"'],
      ["plan.register-key-duplicates", "period"],
      ["apply.register-key-duplicates", "period"],
    ] as const)("%s names SQL and the operation", (code, detail) => {
      for (const locale of ["en", "uk"] as const) {
        const hint = hintOf(code, locale, SHOW)
        for (const part of [
          SHOW.show,
          SQL[locale],
          OPERATION,
          '"replace"',
          detail,
          LIMIT,
        ])
          expect(hint, locale).toContain(part)
      }
    })

    // Ключ, розірваний між пакетами, лишився б без запису, якби другий пакет упав.
    it("names the limit of a batch and keeps one key in one batch", () => {
      const code = "plan.register-period-untruncated"
      const [en, uk] = [hintOf(code, "en", SHOW), hintOf(code, "uk", SHOW)]
      expect(en).toContain(`up to ${BATCH_MAX} operations`)
      expect(en).toContain("on one key in one batch")
      expect(uk).toContain(`до ${BATCH_MAX} операцій`)
      expect(uk).toContain("над одним ключем лишайте в одному пакеті")
    })

    it("a period that is not cut is left to SQL alone", () => {
      const code = "plan.register-period-untruncated"
      expect(hintOf(code, "en", SHOW)).toContain("changed only with SQL")
      expect(hintOf(code, "uk", SHOW)).toContain("змінює лише SQL")
    })

    it("a register that becomes periodic takes its records back by either way", () => {
      for (const locale of ["en", "uk"] as const) {
        const hint = hintOf("plan.not-null-violation", locale, {
          detail: "registerPeriod",
        })
        for (const part of [SQL[locale], OPERATION, '"merge"', LIMIT])
          expect(hint, locale).toContain(part)
      }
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
      for (const locale of ["en", "uk"] as const)
        expect(hintOf(code, locale, params), locale).not.toContain(OPERATION)
    })
  })

  it("localize returns uk text", () => {
    const d = diagnostic("identity.id-missing", "a.meta.json", "/id")
    expect(d.message).toBe("id is missing")
    expect(localize(d, "en")).toEqual({
      message: "id is missing",
      hint: "Run simetra fix to assign ids.",
    })
    expect(localize(d, "uk")).toEqual({
      message: "Немає id",
      hint: "Виконайте simetra fix, щоб призначити id.",
    })
  })

  it("localize fills parameters and parametric hints", () => {
    const d = diagnostic("reference.ambiguous", "a.meta.json", "/x", {
      name: "Item",
      candidates: "Catalog.Item, Document.Item",
    })
    expect(localize(d, "uk")).toEqual({
      message: 'Ім\'я "Item" неоднозначне між Catalog.Item, Document.Item',
      hint: "Кваліфікуйте маркер як <Kind>.<Name>, наприклад Catalog.Item.",
    })
  })

  it("subscription.handler-assigns-mechanics names the problem and the way out", () => {
    const d = diagnostic(
      "subscription.handler-assigns-mechanics",
      "a.meta.json",
      "/handler",
      { function: "app.stamp", problem: "RETURN OLD" }
    )
    expect(localize(d, "en")).toEqual({
      message:
        "Handler app.stamp assigns a column the platform writes or replaces the row (RETURN OLD); the platform maintains updated_at, version, the author columns created_by_id, updated_by_id and the columns of transitions (posted, posted_at, posted_by_id, deletion_mark, published)",
      hint: "Change other columns of NEW and return NEW, or NULL to skip the write. A column of a transition changes only by its action: post, unpost, markDeletion, publish, unpublish.",
    })
    expect(localize(d, "uk")).toEqual({
      message:
        "Обробник app.stamp присвоює колонку, яку пише платформа, або підміняє рядок (RETURN OLD); updated_at, version, колонки авторства created_by_id, updated_by_id і колонки переходів (posted, posted_at, posted_by_id, deletion_mark, published) веде платформа",
      hint: "Змінюйте інші колонки NEW і повертайте NEW або NULL, щоб пропустити запис. Колонку переходу змінює лише її дія: post, unpost, markDeletion, publish, unpublish.",
    })
  })

  it("subscription.handler-assigns-record-key names the problem, the rule and the way out", () => {
    const d = diagnostic(
      "subscription.handler-assigns-record-key",
      "a.meta.json",
      "/handler",
      { function: "app.stamp", problem: "new.period" }
    )
    for (const [locale, rule, fix] of [
      ["en", "never change", "Change only resources and attributes"],
      ["uk", "не змінюються", "Змінюйте лише ресурси й реквізити"],
    ] as const) {
      const { message, hint } = localize(d, locale)
      expect(message).toContain("app.stamp")
      expect(message).toContain("(new.period)")
      expect(message).toContain(rule)
      expect(hint).toContain(fix)
    }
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
      const { message, hint } = localize(
        diagnostic(code, "a.meta.json", "/handler", params),
        "en"
      )
      for (const part of rule) expect(message).toContain(part)
      expect(hint).toContain(fix)
    }
  )

  it("identity.name-reserved tells the key of tabular sections from a standard element", () => {
    const params = { name: "tabularSections", kind: "Catalog" }
    const at = (extra: object) =>
      localize(
        diagnostic("identity.name-reserved", "a.meta.json", "/n", {
          ...params,
          ...extra,
        }),
        "en"
      ).message
    expect(at({ sectionsKey: "tabularSections" })).toBe(
      'Name "tabularSections" is taken: rows of the kind Catalog hold their tabular sections under this key'
    )
    expect(at({})).toBe(
      'Name "tabularSections" is taken by a standard element of the kind Catalog'
    )
  })

  it("localize omits the hint when the rule has none", () => {
    const d = diagnostic("identity.name-duplicate", "a", "/n", {
      name: "X",
      scope: "Y",
    })
    expect(localize(d, "uk")).toEqual({
      message: 'Ім\'я "X" уже оголошене в Y',
    })
  })

  it("plan.identity-trigger-locked renders every reason with its params", () => {
    const params = {
      trigger: "trg_x",
      table: "better_auth.user",
      login: "owner_login",
    }
    for (const reason of ["removed", "disabled"]) {
      const text = MESSAGES["plan.identity-trigger-locked"].en({
        ...params,
        reason,
      })
      for (const value of Object.values(params))
        expect(text, reason).toContain(value)
    }
  })

  it("sql.closed-shell puts the line on the statement only for dynamic SQL", () => {
    const text = (problem: string, locale: "en" | "uk") =>
      localize(
        diagnostic("sql.closed-shell", "a.sql", "", {
          function: "public.f",
          line: 7,
          problem,
        }),
        locale
      ).message
    expect(text("dynamicSql", "en")).toBe(
      "Function public.f is outside the closed shell: its body runs dynamic SQL (EXECUTE, a dynamic cursor or RETURN QUERY EXECUTE) at line 7"
    )
    expect(text("dynamicSql", "uk")).toBe(
      "Функція public.f поза закритою оболонкою: її тіло виконує динамічний SQL (EXECUTE, динамічний курсор чи RETURN QUERY EXECUTE) у рядку 7"
    )
    // Решта проблем — про функцію цілком: рядок її початку.
    expect(text("volatility", "en")).toBe(
      "Function public.f at line 7 is outside the closed shell: its volatility is not explicit"
    )
    expect(text("volatility", "uk")).toBe(
      "Функція public.f у рядку 7 поза закритою оболонкою: її волатильність не явна"
    )
  })

  it("sql.grant-target-unqualified names the target for every reason in both locales", () => {
    const text = (reason: string, target: string, locale: "en" | "uk") =>
      localize(
        diagnostic("sql.grant-target-unqualified", "a.sql", "", {
          line: 3,
          statement: "GRANT",
          reason,
          target,
        }),
        locale
      ).message
    expect(text("unqualified", "v", "en")).toBe(
      "GRANT at line 3 has a target without a schema: v"
    )
    expect(text("unqualified", "v", "uk")).toBe(
      "GRANT у рядку 3 має ціль без схеми: v"
    )
    expect(text("typeReference", "s.f(s.t.c%type)", "en")).toBe(
      "GRANT at line 3 has a %TYPE reference in the signature of s.f(s.t.c%type)"
    )
    expect(text("typeReference", "s.f(s.t.c%type)", "uk")).toBe(
      "GRANT у рядку 3 має посилання %TYPE у сигнатурі s.f(s.t.c%type)"
    )
    expect(text("argumentType", "s.f(citext)", "en")).toBe(
      "GRANT at line 3 has an argument type without a schema in s.f(citext)"
    )
    expect(text("argumentType", "s.f(citext)", "uk")).toBe(
      "GRANT у рядку 3 має тип аргументу без схеми в s.f(citext)"
    )
  })

  it("sql.command-context-write names the function and the form in both locales", () => {
    // Повнота за типом: нова форма без запису тут — помилка `tsc`.
    const forms = Object.keys({
      setConfig: 0,
      setStatement: 0,
      functionOption: 0,
      nonLiteral: 0,
      settingsTable: 0,
      dynamicText: 0,
    } satisfies Record<CommandContextWrite, 0>)
    for (const locale of ["en", "uk"] as const) {
      const messages = forms.map(
        (form) =>
          localize(
            diagnostic("sql.command-context-write", "a.sql", "", {
              name: "public.f",
              form,
            }),
            locale
          ).message
      )
      messages.forEach((message, i) => {
        expect(message).toContain("public.f")
        // Сирий ідентифікатор форми означав би пропущений текст.
        expect(message, `${forms[i]} ${locale}`).not.toContain(forms[i])
      })
      expect(new Set(messages).size).toBe(forms.length)
    }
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
      for (const locale of ["en", "uk"] as const) {
        const render = (p: DiagnosticParams) =>
          localize(
            diagnostic(code, "a.sql", "", {
              name: "public.f",
              unit: "debt",
              ...p,
            }),
            locale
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
          const plain = localize(
            diagnostic(code, "a.sql", "", {
              name: "public.f",
              form: "setConfig",
            }),
            locale
          )
          expect(render(cases[0]!).message).not.toBe(plain.message)
          expect(render(cases[0]!).hint).not.toBe(plain.hint)
        }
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
    for (const locale of ["en", "uk"] as const) {
      const render = (construct: string) =>
        localize(
          diagnostic("sql.head-not-allowed", "a.sql", "", {
            head: "public.h",
            chain: "public.h → public.helper",
            construct,
            detail: "public.x",
            line: 3,
          }),
          locale
        ).message
      const messages = constructs.map(render)
      messages.forEach((message, i) => {
        expect(message).toContain("public.h")
        expect(message).toContain("public.h → public.helper")
        expect(message).toContain("public.x")
        // Сирий ідентифікатор конструкції на місці тексту — пропущений запис.
        expect(message, `${constructs[i]} ${locale}`).not.toBe(
          render("<construct>").replace("<construct>", constructs[i]!)
        )
      })
      expect(new Set(messages).size).toBe(constructs.length)
    }
  })

  it("sql.platform-function-call of an ungrouped twin advises the grouped function, not that it writes", () => {
    for (const locale of ["en", "uk"] as const) {
      const hint = (params: DiagnosticParams) =>
        localize(
          diagnostic("sql.platform-function-call", "a.sql", "", {
            unit: "function:public.f()",
            function: "public.stock_balance_rows",
            line: 1,
            ...params,
          }),
          locale
        ).hint!
      const advised = hint({ grouped: "public.stock_balance" })
      expect(advised).toMatch(/public\.stock_balance(?!_rows)/)
      expect(hint({})).toMatch(/write|пишуть/)
      expect(advised).not.toMatch(/write|пишуть/)
    }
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
    for (const locale of ["en", "uk"] as const) {
      const render = (params: DiagnosticParams) =>
        localize(
          diagnostic("sql.definer-reads-rls", "a.sql", "", {
            object: "public.rpc",
            roles: "PUBLIC, simetra_user",
            line: 3,
            ...params,
          }),
          locale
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
    }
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

  it("sql.head-settings words each problem of the shell", () => {
    const text = (params: DiagnosticParams) =>
      localize(
        diagnostic("sql.head-settings", "a.sql", "", {
          schema: "public",
          name: "f",
          function: "public.f",
          line: 3,
          setting: "TimeZone",
          expected: "UTC",
          ...params,
        }),
        "en"
      ).message
    expect(text({ problem: "missing" })).toBe(
      "Function public.f at line 3 does not set TimeZone = 'UTC' in its CREATE FUNCTION"
    )
    expect(text({ problem: "value", actual: "Europe/Kyiv" })).toBe(
      "Function public.f at line 3 sets TimeZone to 'Europe/Kyiv' instead of 'UTC'"
    )
    expect(text({ problem: "notFixed" })).toBe(
      "Function public.f at line 3 sets TimeZone without a fixed value; it must be 'UTC'"
    )
    expect(text({ problem: "alter" })).toBe(
      "A separate ALTER FUNCTION changes TimeZone of function public.f (line 3); only its CREATE FUNCTION may set it, to 'UTC'"
    )
  })

  // Підказки форм кореня голови називають зафіксовані налаштування з одного
  // джерела, а не копією.
  it.each<[RuleCode, DiagnosticParams]>([
    ["sql.head-settings", { problem: "missing" }],
    ["sql.policy-helper-correlated", { reason: "language" }],
    ["scope.set-function-signature", { reason: "security" }],
    ["scope.set-function-missing", {}],
    ["rights.dimension-function-missing", {}],
    ["rights.dimension-function-signature", { reason: "security" }],
  ])("%s hint names the pinned head settings", (code, params) => {
    for (const locale of ["en", "uk"] as const) {
      expect(
        localize(diagnostic(code, "a.sql", "", params), locale).hint
      ).toContain(pinnedSettingsClause())
    }
  })

  it("sql.function-settings-shell names RESET ALL as every setting", () => {
    const text = (setting: string, locale: "en" | "uk") =>
      localize(
        diagnostic("sql.function-settings-shell", "a.sql", "", {
          function: "public.h",
          setting,
        }),
        locale
      ).message
    expect(text("security", "en")).toBe(
      "ALTER FUNCTION public.h changes security of a function whose shell only its CREATE sets"
    )
    expect(text("*", "en")).toBe(
      "ALTER FUNCTION public.h changes every setting (RESET ALL) of a function whose shell only its CREATE sets"
    )
    expect(text("*", "uk")).toBe(
      "ALTER FUNCTION public.h змінює усі налаштування (RESET ALL) функції, оболонку якої задає лише її CREATE"
    )
  })

  // Платформне слово не є стандартною дією виду (спека запрошень §8): текст
  // «повторює стандартну дію» вводив би в оману.
  it("rights.custom-action-reserved tells a platform word from a standard action", () => {
    for (const locale of ["en", "uk"] as const) {
      const texts = (["standard", "platform"] as const).map((reason) =>
        localize(
          diagnostic("rights.custom-action-reserved", "a.meta.json", "", {
            action: "acceptInvitation",
            kind: "Catalog",
            reason,
          }),
          locale
        )
      )
      expect(new Set(texts.map((t) => t.message)).size, locale).toBe(2)
      expect(new Set(texts.map((t) => t.hint)).size, locale).toBe(2)
      expect(texts[1]!.message, locale).not.toContain("Catalog")
    }
  })

  it("rights.custom-action-effects gives every reason its own text and hint", () => {
    const reasons = [
      "noWrite",
      "transitionColumn",
      "immutableColumn",
      "noTabularSections",
    ]
    for (const locale of ["en", "uk"] as const) {
      const texts = reasons.map((reason) =>
        localize(
          diagnostic("rights.custom-action-effects", "a.meta.json", "", {
            action: "stamp",
            reason,
          }),
          locale
        )
      )
      expect(new Set(texts.map((t) => t.message)).size, locale).toBe(
        reasons.length
      )
      expect(new Set(texts.map((t) => t.hint)).size, locale).toBe(
        reasons.length
      )
    }
  })

  it("renders every closed-form reason of a scope set function as a sentence", () => {
    const reasons: SetFunctionReason[] = ["language", "security", "searchPath"]
    for (const locale of ["en", "uk"] as const) {
      for (const reason of reasons) {
        const { message } = localize(
          diagnostic("scope.set-function-signature", "", "", {
            function: "public.f",
            reason,
          }),
          locale
        )
        expect(message, `${reason} ${locale}`).not.toMatch(
          new RegExp(`: ${reason}$`)
        )
      }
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
    for (const locale of ["en", "uk"] as const) {
      const texts = reasons.map(
        (reason) =>
          localize(
            diagnostic("sql.policy-helper-correlated", "a.sql", "", {
              schema: "public",
              name: "f",
              function: "public.f",
              reason,
              detail: "<rest>",
              line: 3,
            }),
            locale
          ).message
      )
      texts.forEach((text, i) => {
        expect(text).toContain("public.f")
        expect(text).toContain("<rest>")
        expect(text, `${reasons[i]} ${locale}`).not.toContain(`: ${reasons[i]}`)
      })
      expect(new Set(texts).size, locale).toBe(reasons.length)
    }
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
    expect(localize(d, "en").hint).toContain(
      "a function named in the metadata (the set function of a scope kind, the values function of a dimension, the handler of a subscription)"
    )
    expect(localize(d, "uk").hint).toContain(
      "функція, названа в метаданих (функція множини виду скоупу, функція значень виміру, обробник підписки)"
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
    for (const [locale, way] of [
      ["en", "take app_login out of readers"],
      ["uk", "вилучити app_login з readers"],
    ] as const) {
      const hint = (extra: Record<string, string>) =>
        localize(
          {
            code: "plan.policy-function-reachable",
            params: { ...params, ...extra },
          },
          locale
        ).hint
      expect(hint({ groups: "readers" })).toContain(params.revoke)
      expect(hint({ groups: "readers" })).toContain(way)
      expect(hint({})).not.toContain("app_login")
      expect(hint({})).not.toContain("undefined")
    }
  })

  // REVOKE членства падає, коли член передав його далі, а вихід із групи не
  // забирає прямий грант: без цих речень порада не веде до кінця.
  it("plan.policy-function-reachable tells what to do with dependent and direct grants", () => {
    for (const [locale, direct] of [
      ["en", "revoke that grant too"],
      ["uk", "прямий грант теж відкличте"],
    ] as const) {
      const { hint } = localize(
        {
          code: "plan.policy-function-reachable",
          params: {
            role: "app_login",
            functions: "sets.f",
            executeRoles: "feed",
            usageRoles: "pg_read_all_data",
            revoke: "REVOKE pg_read_all_data FROM readers;",
            groups: "readers",
          },
        },
        locale
      )
      expect(hint).toContain("dependent privileges exist")
      expect(hint).toContain("CASCADE")
      expect(hint).toContain(direct)
    }
  })

  // Порада мусить бути правдивою для кожного, кого кличуть: функція політики,
  // функція, що сама її кличе, процедура чи агрегат, решта.
  it("sql.closed-function-call names a way out for each called function and the builtin", () => {
    const hint = (locale: "en" | "uk", extra: Record<string, string> = {}) =>
      localize(
        diagnostic("sql.closed-function-call", "a.sql", "", {
          ...extra,
          schema: "sets",
          name: "f",
          function: "sets.f",
          unit: "function:public.w()",
          line: 3,
        }),
        locale
      ).hint
    for (const part of [
      "moving the policy function does not help",
      "calls a policy function, first move the shared logic out",
      "move the policy functions to a schema of their own",
      "with callers: []",
      "a procedure or an aggregate cannot be declared",
    ])
      expect(hint("en")).toContain(part)
    for (const part of [
      "перенесення функції політики не допоможе",
      "сама кличе функцію політики, спершу так само винесіть",
      "функції політик — у власну схему",
      "з callers: []",
      "процедуру й агрегат задекларувати не можна",
    ])
      expect(hint("uk")).toContain(part)
    expect(hint("en")).not.toContain("pg_catalog")
    expect(hint("en", { bare: "builtin" })).toContain(
      "write pg_catalog.f if you mean the builtin"
    )
    expect(hint("uk", { bare: "builtin" })).toContain("напишіть pg_catalog.f")
    for (const part of [
      "If you mean the column, rename the function",
      "SET search_path = ''",
    ])
      expect(hint("en", { bare: "attribute" })).toContain(part)
    expect(hint("uk", { bare: "attribute" })).toContain("перейменуйте функцію")
    expect(hint("en")).not.toContain("search_path")
  })

  it("sql.policy-helper-correlated opens with the broken condition and hints only at the named reasons", () => {
    const of = (reason: string, also?: string) =>
      localize(
        diagnostic("sql.policy-helper-correlated", "a.sql", "", {
          schema: "public",
          name: "f",
          function: "public.f",
          reason,
          ...(also === undefined ? {} : { also, detail: also }),
          line: 3,
        }),
        "en"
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
    const en = localize(d, "en").hint!.toLowerCase()
    expect(en).toContain("<reference column> in (select <schema>.g())")
    expect(en).toContain("<owner column> = <actor function>")
    expect(en).toContain("never a constant")
    expect(en).toContain("names the tenant")
    expect(en).toContain("declare a foreign key on it")
    const uk = localize(d, "uk").hint!.toLowerCase()
    expect(uk).toContain("<носій посилання> in (select <схема>.g())")
    expect(uk).toContain("<колонка власника> = <функція актора>")
    expect(uk).toContain("ніколи не константою")
    expect(uk).toContain("оголосіть на ній зовнішній ключ")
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
    for (const locale of ["en", "uk"] as const) {
      const messages = reasons.map((reason) => {
        const { message } = localize(
          diagnostic("promote.expression-invalid", "", "", {
            at: "/fill/0/expression",
            expression: "x",
            reason,
          }),
          locale
        )
        expect(message, `${reason} ${locale}`).not.toMatch(
          new RegExp(`: ${reason}$`)
        )
        return message
      })
      expect(new Set(messages).size, locale).toBe(reasons.length)
    }
  })

  // Збій `ALTER TABLE` на тригері — не проблема даних, а запис (спека
  // промоції §7.2) іде під закріпленим `search_path`
  it.each(["en", "uk"] as const)(
    "apply.permission-required names the wider right, the rule and the exact --allow (%s)",
    (locale) => {
      const code = "apply.permission-required" as const
      const access = "grants EXECUTE on function app.f(integer) to public"
      const allow = "access:function:app.f"
      const wide = localize(
        { code, params: { items: `s1, ${allow}`, access, allow } },
        locale
      )
      expect(wide.message).toContain(access)
      expect(wide.message).toContain(locale === "en" ? "Rule: " : "Правило: ")
      expect(wide.hint).toContain(`--allow '${allow}'`)
      // `--allow` ділить за комою, тож токен із комою — лише списком MCP
      const listed = '["access:app.\\"a,b\\""]'
      const comma = localize(
        {
          code,
          params: { items: 'access:app."a,b"', access, allowList: listed },
        },
        locale
      )
      expect(comma.hint).toContain(listed)
      expect(comma.hint).toContain("MCP")
      expect(comma.hint).not.toContain("--allow '")
      const plain = localize({ code, params: { items: "s1" } }, locale)
      expect(plain.message).not.toContain("undefined")
      expect(plain.message).not.toContain(
        locale === "en" ? "Rule: " : "Правило: "
      )
      expect(plain.hint).not.toContain("--allow")
    }
  )

  it("chooses the hint of apply.data-step-failed by the statement", () => {
    const hint = (params: Record<string, string>, locale: "en" | "uk") =>
      localize(
        diagnostic("apply.data-step-failed", "", "", {
          table: "app.u",
          steps: "d1",
          sqlstate: "55006",
          error: "e",
          ...params,
        }),
        locale
      ).hint
    const write = (statement: string) => ({ phase: "write", statement })
    for (const statement of ["trigger-disable", "trigger-enable"]) {
      expect(hint(write(statement), "en")).toMatch(/not a data problem/)
      expect(hint(write(statement), "en")).not.toMatch(/Fix the data/)
      expect(hint(write(statement), "uk")).not.toMatch(/Виправте дані/)
    }
    expect(hint(write("update"), "en")).toMatch(/Fix the data.*search_path/s)
    expect(hint(write("update"), "uk")).toMatch(/Виправте дані.*search_path/s)
    expect(hint({ phase: "compute" }, "en")).not.toMatch(/search_path/)
    // Текст повідомлення теж називає перемикання тригерів, а не запис
    expect(
      localize(
        diagnostic("apply.data-step-failed", "", "", {
          ...write("trigger-enable"),
          table: "app.u",
          steps: "d1",
          sqlstate: "55006",
          error: "e",
        }),
        "en"
      ).message
    ).toMatch(/^Enabling the user triggers of app\.u/)
  })

  // Тип, якого план не називає, не лікується «спершу зміною типу»
  it("gives the unparsed type of a data step its own hint", () => {
    const hint = (detail: string, locale: "en" | "uk") =>
      localize(
        diagnostic("plan.promotion-unsupported", "", "", {
          reason: "dataStepType",
          detail,
        }),
        locale
      ).hint
    for (const locale of ["en", "uk"] as const) {
      expect(hint("unparsed", locale)).not.toBe(hint("missing", locale))
      expect(hint("unparsed", locale)).not.toBe(hint("cast", locale))
    }
    expect(hint("unparsed", "en")).toMatch(/a type the plan can name/)
    expect(hint("missing", "en")).toMatch(/Apply the change of the type first/)
  })

  // Правило `UPDATE` — своя причина й порада (спека промоції §4)
  it("renders the rewrite rule detail of dataStepTable", () => {
    const text = (detail: string | undefined, locale: "en" | "uk") =>
      localize(
        diagnostic("plan.promotion-unsupported", "", "", {
          reason: "dataStepTable",
          ...(detail === undefined ? {} : { detail }),
        }),
        locale
      )
    for (const locale of ["en", "uk"] as const) {
      expect(text("rule", locale).message).toMatch(/UPDATE/)
      expect(text("rule", locale).hint).toMatch(/UPDATE/)
      expect(text(undefined, locale).message).not.toMatch(/UPDATE/)
    }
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
    const uk = localize(d, "uk")
    expect(uk.message).toBe(
      "Права на public.my_orgs() генеруються з метаданих; цей оператор їм суперечить"
    )
    expect(uk.hint).toBe(
      "Приберіть оператор; simetra fix прибирає його, коли всі цілі належать платформі, — оператор, що називає й чужі об'єкти, ділять вручну. Зовнішня роль дістає EXECUTE на функцію політики з TO політики-викликача, а грант на задекларовану функцію — лише коли декларація має викликача user і check."
    )
  })

  it.each([
    { form: "policy", en: "Verbatim policy", uk: "Дослівна політика" },
    { form: "trigger", en: "Verbatim trigger", uk: "Дослівний тригер" },
  ])(
    "sql.kind-table-verbatim names the $form and its kind table",
    ({ form, en, uk }) => {
      const d = diagnostic("sql.kind-table-verbatim", "sql/public/x.sql", "", {
        identity: `${form}:public.task.p`,
        table: "public.task",
        form,
        line: 3,
      })
      expect(d.message).toBe(
        `${en} ${form}:public.task.p at line 3 is on public.task, a table of a kind`
      )
      expect(localize(d, "uk").message).toBe(
        `${uk} ${form}:public.task.p у рядку 3 стоїть на public.task — таблиці виду`
      )
      // Підказка веде до тієї самої заміни, що й модуль виду: політика —
      // права, тригер — підписка.
      expect(d.hint).toContain(
        form === "policy" ? "Row access is declared" : "EventSubscription"
      )
    }
  )

  it.each([
    { form: "policy", en: "Verbatim policy", uk: "Дослівна політика" },
    { form: "trigger", en: "Verbatim trigger", uk: "Дослівний тригер" },
  ])(
    "sql.kind-table-verbatim names the identity source for a $form on it",
    ({ form, en, uk }) => {
      const d = diagnostic("sql.kind-table-verbatim", "sql/public/x.sql", "", {
        identity: `${form}:better_auth."user".p`,
        table: "better_auth.user",
        form,
        line: 3,
      })
      expect(d.message).toBe(
        `${en} ${form}:better_auth."user".p at line 3 is on better_auth.user, the identity source of the database provider`
      )
      expect(localize(d, "uk").message).toBe(
        `${uk} ${form}:better_auth."user".p у рядку 3 стоїть на better_auth.user — джерелі ідентичностей провайдера бази`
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
    expect(localize(d, "uk").message).toContain("ім'я без схеми")
    expect(localize(d, "uk").hint).toContain("кваліфікуйте ім'я цією схемою")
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
    expect(localize(d, "uk").message).toBe(
      "Одиниця view:public.v у рядку 3 викликає nextval над послідовністю ledger_id_seq (ім'я без схеми, тож його розв'язано fail-closed)"
    )
    expect(localize(d, "uk").hint).toContain("кваліфікованим їхньою схемою")
    expect(localize(d, "uk").hint).toContain("кваліфікуйте ім'я цією схемою")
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
    expect(localize(d, "uk").message).toBe(
      "Функція public.f у рядку 3 виконує InsertStmt над public.task — таблицею виду"
    )
    // Підказка називає, хто пише таблицю виду, а не заміну політики чи тригера.
    expect(d.hint).toContain("Only the platform writes a table of a kind")
    expect(localize(d, "uk").hint).toContain("Таблицю виду пише лише платформа")
  })

  it.each([
    { statement: "AlterDatabaseSetStmt", en: "runs AlterDatabaseSetStmt" },
    {
      statement: "nonLiteralExecute",
      en: "runs EXECUTE of a non-literal text",
    },
    {
      statement: "dynamicText",
      en: "calls a function that executes SQL text",
    },
    { statement: "language", en: "is written in a language" },
    { statement: "unread", en: "has a part the compiler could not read" },
    { statement: "longText", en: "too long for the compiler to read" },
  ])(
    "sql.function-body-statement gives $statement its own text",
    ({ statement, en }) => {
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
      expect(d.message).toContain(en)
      expect(localize(d, "uk").message).not.toBe(d.message)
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
    const uk = localize(d, "uk")
    expect(uk.message).toBe(
      'PersonalVariants не має обсягу "any": роль довідника задає обсяги own'
    )
    expect(uk.hint).toBe("Задайте extent запису: own.")
  })

  it.each<
    Record<"en" | "fix" | "ukFix", string> & { params: DiagnosticParams }
  >([
    {
      params: { key: "access" },
      en: 'cannot have "access"',
      fix: 'Remove "access", even with an empty value',
      ukFix: 'Приберіть "access", навіть із порожнім значенням',
    },
    {
      params: { key: "scope", expected: "none" },
      en: 'must have scope "none"',
      fix: 'Set scope to "none"',
      ukFix: 'Задайте scope "none"',
    },
  ])(
    "catalog.role-file-key names the fix of $params.key",
    ({ params, en, fix, ukFix }) => {
      const d = diagnostic("catalog.role-file-key", "x.meta.json", "", {
        name: "PersonalVariants",
        role: "personalVariants",
        allowed: "id, name",
        ...params,
      })
      expect(d.message).toBe(
        `Catalog "PersonalVariants" with role personalVariants ${en}`
      )
      expect(d.hint).toContain("allows only the keys id, name")
      expect(d.hint).toContain(fix)
      expect(localize(d, "uk").hint).toContain(ukFix)
    }
  )

  it.each([
    {
      params: { feature: "trackAuthor" },
      en: "or remove the field.",
      uk: "або приберіть поле.",
    },
    {
      params: { feature: "role personalVariants", role: "personalVariants" },
      en: "or remove this catalog or its role.",
      uk: "або приберіть цей довідник чи його role.",
    },
  ])(
    "users.catalog-missing names the fix of $params.feature",
    ({ params, en, uk }) => {
      const d = diagnostic("users.catalog-missing", "x.meta.json", "", {
        kind: "Catalog",
        name: "X",
        ...(params as DiagnosticParams),
      })
      expect(d.hint).toBe(`Add a catalog with role users, ${en}`)
      expect(localize(d, "uk").hint).toBe(
        `Додайте довідник із роллю users ${uk}`
      )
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
    for (const hint of [d.hint, localize(d, "uk").hint]) {
      expect(hint).toContain(entry)
      expect(hint).toContain("deny")
      expect(hint).toContain("everyUser")
    }
  })

  it.each<{ params: Record<string, string>; en: string }>([
    {
      params: { form: "set", setting: "statement_timeout" },
      en: "runs SET statement_timeout without LOCAL",
    },
    { params: { form: "reset" }, en: "runs RESET ALL" },
    {
      params: { form: "reset", setting: "lock_timeout" },
      en: "runs RESET lock_timeout",
    },
    {
      params: { form: "setConfig", setting: "lock_timeout" },
      en: "calls set_config('lock_timeout', …) without the literal true",
    },
  ])(
    "sql.function-body-session-setting gives $params.form its own text",
    ({ params, en }) => {
      const d = diagnostic(
        "sql.function-body-session-setting",
        "sql/public/x.sql",
        "",
        { function: "public.f", ...params, line: 3 }
      )
      expect(d.message).toContain(en)
      expect(localize(d, "uk").message).not.toBe(d.message)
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
      en: "view:public.v at line 2 calls query_to_xml, a function an expression may not call",
    },
    // Вираз метаданих прийнятої таблиці: місце — вказівник поля, без рядка.
    {
      file: "custom-tables/Log/Log.meta.json",
      pointer: "/columns/0/default",
      params: {
        unit: "public.log",
        call: "pg_catalog.set_config",
      } as DiagnosticParams,
      en: "public.log calls pg_catalog.set_config, a function an expression may not call",
    },
  ])(
    "sql.expression-call-not-allowed: $en",
    ({ file, pointer, params, en }) => {
      const d = diagnostic(
        "sql.expression-call-not-allowed",
        file,
        pointer,
        params
      )
      expect(d.message).toBe(en)
      expect(localize(d, "uk").message).toContain(String(params.call))
      expect(localize(d, "uk").message).not.toBe(en)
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
      for (const hint of [d.hint, localize(d, "uk").hint]) {
        expect(hint).toContain(command)
      }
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
    expect(localize(d, "uk").message).toBe(
      `Прийняте джерело "grants" платформа лише читає: шляхи запису в нього — застосунку, і запобіжники прав на них не діють, доки таблиці прав не промотовано`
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
      expect(localize(d, "uk").message).toContain(value)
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
      for (const locale of ["en", "uk"] as const) {
        const texts = reasons.map((reason) =>
          localize(
            diagnostic(code, "", "", {
              source: "polyGrants",
              table: "SourceRole",
              column: "scopeType",
              reason,
            }),
            locale
          )
        )
        for (const text of texts) expect(text.message).toContain("polyGrants")
        expect(new Set(texts.map((t) => t.message)).size, locale).toBe(
          reasons.length
        )
        // Причини scope і column мають одну пораду — про скоуп-колонку таблиці.
        const hints = code === "rights.source-scope-column" ? 5 : reasons.length
        expect(new Set(texts.map((t) => t.hint)).size, locale).toBe(hints)
      }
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
  ] as const)(
    "%s names its parameters in both locales",
    (code, params, severity) => {
      const d = diagnostic(code, "", "", params)
      expect(d.severity).toBe(severity)
      for (const value of Object.values(params)) {
        expect(d.message).toContain(value)
        expect(localize(d, "uk").message).toContain(value)
      }
    }
  )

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
    expect(localize(d, "uk").message).toBe(
      'Роль OrgMember не може дати "create" на корені скоупу Organization: create кореня скоупу дає лише явний грант глобальної ролі чи ролі кожного користувача з обсягом any чи own, а решту дій — роль його виду скоупу'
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
    expect(localize(d, "uk").message).toBe(
      'Контейнер Squad у виді скоупу "team" без членства'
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
    const uk = localize(d, "uk")
    expect(uk.message).toBe(
      "Тригер audit_x на better_auth.user уже є і створений не Simetra; згенерований тригер тихо замінив би його"
    )
    expect(uk.hint).toBe(
      "План не записано. Перейменуйте наявний тригер (ALTER TRIGGER … RENAME TO …): він працюватиме далі під новим ім'ям. Підписці можна й дати інший physicalName."
    )
  })

  it("plan.numbering-backfill names the step, the column and the table", () => {
    const d = diagnostic("plan.numbering-backfill", "", "", {
      step: "s3",
      column: "region",
      table: "public.item",
    })
    expect(d.message).toContain(
      "Step s3 fills the NULL values of column region of public.item"
    )
    expect(d.hint).toBe(
      "No plan was written. Apply the change in two steps: first the numbering change, then the change that makes the column NOT NULL."
    )
    const uk = localize(d, "uk")
    expect(uk.message).toContain(
      "Крок s3 заповнює NULL колонки region таблиці public.item"
    )
    expect(uk.hint).toContain("План не записано.")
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
    const uk = localize(d, "uk")
    expect(uk.message).toBe(
      "Тригер items_price на app.items спрацьовував на UPDATE OF price, qty; підписка спрацьовує лише на справжню зміну значення"
    )
    expect(uk.hint).toBe(
      "Перевірте обробник: UPDATE, що записує в ці колонки їхні поточні значення, його більше не запускає."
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
    ["plan.rights-full-access-lost", { scopes: "global, scope:org:A" }],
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
  ] as const)("%s names its parameters in both locales", (code, params) => {
    const d = diagnostic(code, "", "", params)
    for (const message of [d.message, localize(d, "uk").message]) {
      for (const value of Object.values(params)) {
        expect(message).toContain(String(value))
      }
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
  ] as const)("%s names its parameters in both locales", (code, params) => {
    const d = diagnostic(code, "", "", params)
    expect(d.severity).toBe("error")
    expect(d.hint).toBeDefined()
    for (const message of [d.message, localize(d, "uk").message]) {
      for (const value of Object.values(params)) {
        expect(message).toContain(String(value))
      }
    }
  })

  it("plan.rights-source-unknown-keys omits the rest when there is none", () => {
    const d = diagnostic("plan.rights-source-unknown-keys", "", "", {
      source: "grants",
      keys: "boss",
      more: 0,
    })
    for (const message of [d.message, localize(d, "uk").message]) {
      expect(message).not.toContain("0")
    }
  })

  it("sql.domain-check-not-allowed names the domain, the construct and the chain", () => {
    for (const locale of ["en", "uk"] as const) {
      const message = localize(
        diagnostic("sql.domain-check-not-allowed", "a.sql", "", {
          domain: "public.d",
          chain: "public.d → public.log_it",
          construct: "language",
          line: 2,
        }),
        locale
      ).message
      expect(message).toContain("public.d → public.log_it")
      // Конструкція — текстом судді голів, а не сирим ідентифікатором.
      expect(message).not.toMatch(/runs language|виконує language/)
    }
  })

  it.each<{ params: DiagnosticParams; en: string }>([
    { params: { extension: "pgcrypto" }, en: "without SCHEMA" },
    {
      params: { extension: "pgcrypto", schema: "public" },
      en: "in schema public",
    },
  ])("sql.debt-extension-schema: $en", ({ params, en }) => {
    const d = diagnostic("sql.debt-extension-schema", "a.sql", "", params)
    expect(d.severity).toBe("error")
    expect(d.message).toContain(en)
    expect(d.message).not.toContain("undefined")
    expect(localize(d, "uk").message).not.toContain("undefined")
  })

  it("promote.cascade-to-restrict names the foreign key and the consequence", () => {
    const d = diagnostic("promote.cascade-to-restrict", "a.meta.json", "", {
      table: "app.contacts",
      foreignKey: "contacts_fk",
      columns: "counterparty_id",
      action: "cascade",
    })
    expect(d.severity).toBe("warning")
    for (const text of [d.message, localize(d, "uk").message]) {
      expect(text).toContain("app.contacts")
      expect(text).toContain("contacts_fk")
      expect(text).toContain("counterparty_id")
    }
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
  it.each(["en", "uk"] as const)("%s tells its three causes apart", (l) => {
    const entry = MESSAGES["report.formula-scale"]
    const limit = entry[l]({ field: "scale" })
    const component = entry[l]({ component: "raw" })
    expect(limit).toContain("30")
    expect(component).toContain('"raw"')
    expect(new Set([limit, component, entry[l]({})]).size).toBe(3)
  })
})
