import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  emitEntityTypes,
  type CompiledModel,
} from "simetra/compiler"
import {
  KIND_REGISTRY,
  SECTIONS_KEY,
  type CatalogEntryAttribute,
  type ClientCatalog,
  type MetadataKind,
  type RuntimeCatalog,
} from "simetra/model"
import { postingK3Layer } from "./fixtures/posting-k3"
import {
  adminRoles,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
  type Layer,
} from "./fixtures/rights"
import { expectClean } from "./helpers"

/**
 * Поля записів каталогу рантайму проти інших виходів тієї самої моделі.
 * Домен дає скоуплені об'єкти, документ, пари, ТЧ, стандартну ТЧ «Ролей»,
 * копії носіїв прав і регістри.
 */
const compiled = async (layer: Layer = {}): Promise<CompiledModel> => {
  const result = await compileRights(
    policyDomain(
      writeRoles(),
      adminRoles(),
      commandCoreLayer(),
      postingK3Layer(),
      layer
    )
  )
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  return result.model!
}

let model: CompiledModel
let catalog: RuntimeCatalog
beforeAll(async () => {
  model = await compiled()
  catalog = buildRuntimeCatalog(model)
})

/** Поля інтерфейсу рядка й ТЧ шапки: ім'я ТЧ → ім'я її інтерфейсу. */
interface EntityType {
  fields: string[]
  sections: Map<string, string>
}

const nameOf = (node: ts.PropertyName | ts.ModuleName | ts.EntityName) =>
  ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : node.getText()

/** Інтерфейси згенерованого `.d.ts` за шляхом `Простір.Об'єкт[.ТЧ]`. */
function entityTypes(code: string): Map<string, EntityType> {
  const found = new Map<string, EntityType>()
  const visit = (statements: readonly ts.Statement[], path: string[]) => {
    for (const node of statements) {
      if (
        ts.isModuleDeclaration(node) &&
        node.body !== undefined &&
        ts.isModuleBlock(node.body)
      ) {
        visit(node.body.statements, [...path, nameOf(node.name)])
      }
      if (!ts.isInterfaceDeclaration(node) || path.length === 0) continue
      const type: EntityType = { fields: [], sections: new Map() }
      for (const member of node.members) {
        if (!ts.isPropertySignature(member)) continue
        const name = nameOf(member.name)
        if (name !== SECTIONS_KEY || !ts.isTypeLiteralNode(member.type!)) {
          type.fields.push(name)
          continue
        }
        for (const section of member.type.members) {
          if (!ts.isPropertySignature(section)) continue
          // `<Простір>_<Об'єкт>_<ТЧ>[]`: останній сегмент — ім'я інтерфейсу.
          const row = section.type as ts.ArrayTypeNode
          const alias = nameOf(
            (row.elementType as ts.TypeReferenceNode).typeName
          )
          type.sections.set(nameOf(section.name), alias.split("_").at(-1)!)
        }
      }
      found.set([...path, node.name.text].join("."), type)
    }
  }
  visit(
    ts.createSourceFile("entities.d.ts", code, ts.ScriptTarget.ES2022, true)
      .statements,
    []
  )
  return found
}

const namespaceOf = (kind: MetadataKind) =>
  KIND_REGISTRY[kind].dir
    .split("-")
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join("")

/** Основна таблиця запису регістра: записи чи рухи. */
const mainTableOf = <T>(register: {
  readonly records?: T | undefined
  readonly movements?: T | undefined
}): T => (register.records ?? register.movements)!

const names = (attributes: readonly { name: string }[]) =>
  attributes.map((a) => a.name)

describe("the entity types and the runtime catalog name the same fields", () => {
  it("objects, tabular sections and register movements", () => {
    const seen = { sections: 0, registers: 0, pairs: 0, scoped: 0 }
    const types = entityTypes(emitEntityTypes(model))
    for (const object of catalog.objects) {
      const path = `${namespaceOf(object.kind)}.${object.name}`
      const type = types.get(path)
      expect(type, path).toBeDefined()
      // Ключ і версія — поля рядка, але не реквізити запису.
      expect(type!.fields.sort(), path).toEqual(
        [object.keyName, object.versionName, ...names(object.attributes)].sort()
      )
      expect([...type!.sections.keys()].sort(), path).toEqual(
        names(object.tabularSections).sort()
      )
      for (const section of object.tabularSections) {
        const row = `${path}.${type!.sections.get(section.name)}`
        expect(types.get(row)?.fields.sort(), row).toEqual(
          [
            section.keyName,
            section.parentName,
            section.lineNumberName,
            ...names(section.attributes),
          ].sort()
        )
        seen.sections += 1
      }
      if (object.scopeColumn !== undefined) seen.scoped += 1
      seen.pairs += object.attributes.filter((a) => a.pair).length
    }
    for (const register of catalog.registers ?? []) {
      const path = `${namespaceOf(register.kind)}.${register.name}`
      expect(types.get(path)?.fields.sort(), path).toEqual(
        names(mainTableOf(register).columns).sort()
      )
      seen.registers += 1
    }
    // Без цього рівність мовчки пройшла б на домені без потрібних форм.
    for (const [form, count] of Object.entries(seen)) {
      expect(count, form).toBeGreaterThan(0)
    }
  })
})

describe("the date of a document", () => {
  // Факт реєстру виду, а не ім'я `date` чи тип: інший `DateTime` часу від
  // платформи не дістане, тож лишається обов'язковим, яким його оголошено.
  it("only the date the kind numbers by is `autotime`, and a command may omit it", () => {
    const attributes = [
      ...catalog.objects.flatMap((o) => [
        ...o.attributes.map((a) => ({ ...a, of: o })),
        ...o.tabularSections.flatMap((s) =>
          s.attributes.map((a) => ({ ...a, of: undefined }))
        ),
      ]),
      ...(catalog.registers ?? []).flatMap((r) =>
        r.fields.map((a) => ({ ...a, of: undefined }))
      ),
    ]
    const documents = catalog.objects.filter((o) => o.kind === "Document")
    expect(documents.length).toBeGreaterThan(1)
    const timed = attributes.filter((a) => a.autotime === true)
    expect(timed.map((a) => [a.of?.name, a.name])).toEqual(
      documents.map((o) => [o.name, "date"])
    )
    for (const date of timed)
      expect(date).toMatchObject({
        type: "DateTime",
        required: false,
        notNull: true,
        insert: true,
        update: true,
      })
  })
})

describe("the runtime catalog and the physical columns", () => {
  // Типи сутностей і каталог читають той самий `entityFields`, тож поле,
  // загублене в ньому, видно лише проти самих колонок знімка.
  it("every column is a catalog field or a named non-field column", () => {
    const seen = new Map<string, number>()
    const check = (
      name: { schema: string; name: string },
      attributes: readonly CatalogEntryAttribute[],
      fixed: Readonly<Record<string, string>>
    ) => {
      const table = model.physical.tables.find(
        (t) => t.schema === name.schema && t.name === name.name
      )!
      const fields = new Set(
        attributes.flatMap((a) =>
          a.pair === undefined ? [a.column] : [a.pair.typeColumn, a.column]
        )
      )
      const outside = table.columns.flatMap((column) => {
        const { origin } = column
        const kind =
          fixed[column.name] ??
          (origin.searchOf !== undefined
            ? "search"
            : origin.recorderGuard === true
              ? "recorderGuard"
              : origin.standard === "singleton"
                ? "singleton"
                : undefined)
        if (kind !== undefined) {
          seen.set(kind, (seen.get(kind) ?? 0) + 1)
          // Названий клас поля не дає: інакше перелік ховав би зайве поле.
          return fields.has(column.name) ? [`${column.name}: ${kind}`] : []
        }
        return fields.has(column.name) ? [] : [column.name]
      })
      expect(outside, table.name).toEqual([])
    }
    for (const object of catalog.objects) {
      check(object.table, object.attributes, {
        [object.key]: "key",
        [object.versionColumn]: "version",
      })
      for (const section of object.tabularSections) {
        check(section.table, section.attributes, {
          [section.key]: "sectionKey",
          [section.parent]: "sectionParent",
          [section.lineNumber]: "sectionLineNumber",
        })
      }
    }
    for (const register of catalog.registers ?? []) {
      const main = mainTableOf(register)
      check(main.table, main.columns, {})
    }
    for (const kind of ["key", "version", "sectionKey", "recorderGuard"]) {
      expect(seen.get(kind), kind).toBeGreaterThan(0)
    }
  })
})

/** Реквізити кожного запису обох каталогів за шляхом `Об'єкт[.ТЧ].реквізит`. */
function attributesByPath(from: RuntimeCatalog | ClientCatalog) {
  const found = new Map<string, CatalogEntryAttribute>()
  const add = (path: string, list: readonly CatalogEntryAttribute[]) => {
    for (const a of list) found.set(`${path}.${a.name}`, a)
  }
  for (const object of from.objects) {
    add(object.name, object.attributes)
    for (const section of object.tabularSections) {
      add(`${object.name}.${section.name}`, section.attributes)
    }
  }
  for (const register of from.registers ?? []) {
    add(register.name, register.fields)
    add(`${register.name}.main`, mainTableOf(register).columns)
    for (const table of register.virtualTables) {
      add(`${register.name}.${table.kind}`, table.columns)
    }
  }
  return found
}

describe("the service mark", () => {
  // Очікуване — з фізичного походження колонки, а не з каталогу: носій скоупу
  // (`scopeKindId`) і копія носія прав (`copyOf`).
  const serviceColumns = (table: { schema: string; name: string }) =>
    model.physical.tables
      .find((t) => t.schema === table.schema && t.name === table.name)!
      .columns.filter(
        (c) =>
          c.origin.scopeKindId !== undefined || c.origin.copyOf !== undefined
      )
      .map((c) => c.name)
  const marked = (attributes: readonly CatalogEntryAttribute[]) =>
    attributes.filter((a) => a.service === true).map((a) => a.column)

  it("is on the scope carrier and the rights copies, and only on them", () => {
    let carriers = 0
    let copies = 0
    const check = (
      table: { schema: string; name: string },
      attributes: readonly CatalogEntryAttribute[],
      path: string
    ) => {
      const present = new Set(attributes.map((a) => a.column))
      expect(marked(attributes), path).toEqual(
        serviceColumns(table).filter((c) => present.has(c))
      )
      copies += attributes.filter((a) => a.service && a.copy).length
      carriers += attributes.filter((a) => a.service && !a.copy).length
    }
    for (const object of catalog.objects) {
      check(object.table, object.attributes, object.name)
      for (const section of object.tabularSections) {
        check(section.table, section.attributes, section.name)
      }
    }
    for (const register of catalog.registers ?? []) {
      const main = mainTableOf(register)
      check(main.table, main.columns, register.name)
    }
    expect(carriers).toBeGreaterThan(0)
    expect(copies).toBeGreaterThan(0)
  })

  it("reaches the client catalog", () => {
    const client = attributesByPath(buildClientCatalog(catalog, model))
    const services = [...attributesByPath(catalog)].filter(([, a]) => a.service)
    expect(services.length).toBeGreaterThan(0)
    for (const [path] of services) {
      expect(client.get(path)?.service, path).toBe(true)
    }
  })
})

describe("the attribute id", () => {
  it("is absent exactly on service attributes and standard section columns, in both catalogs", () => {
    const standard = catalog.objects.flatMap((o) =>
      o.tabularSections
        .filter((s) => s.id.includes("#"))
        .flatMap((s) =>
          s.attributes.map((a) => `${o.name}.${s.name}.${a.name}`)
        )
    )
    expect(standard.length).toBeGreaterThan(0)
    for (const from of [catalog, buildClientCatalog(catalog, model)]) {
      const all = [...attributesByPath(from)]
      const paths = (list: typeof all) => list.map(([path]) => path)
      const without = all.filter(([, a]) => a.id === undefined)
      expect(without.length).toBeGreaterThan(0)
      expect(paths(without)).toEqual(
        paths(all.filter(([path, a]) => a.service || standard.includes(path)))
      )
    }
  })

  it("is the same in the client catalog", () => {
    const client = attributesByPath(buildClientCatalog(catalog, model))
    for (const [path, { id }] of attributesByPath(catalog)) {
      expect(client.get(path)?.id, path).toBe(id)
    }
  })

  // Інтерфейс знаходить реквізит за id, який стадія 2 записала для елемента
  // форми. Очікуване — з індексу посилань: форма кожного об'єкта називає всі
  // його неслужбові реквізити й колонки ТЧ.
  it("equals the id stage 2 resolves for a form element", async () => {
    const layer: Layer = {}
    const expected: { file: string; pointer: string; id?: string }[] = []
    const seen = { declared: 0, standard: 0, rows: 0 }
    for (const object of catalog.objects) {
      const { file } = model.objects.find((o) => o.id === object.id)!
      const named = object.attributes.filter((a) => !a.service)
      const elements: Record<string, unknown>[] = named.map((a, i) => {
        const pointer = `/presentation/form/elements/${i}/attribute`
        expected.push({ file, pointer, id: a.id })
        seen[a.id?.includes("#") ? "standard" : "declared"] += 1
        return { type: "field", attribute: a.name }
      })
      for (const section of object.tabularSections) {
        // Колонки стандартної ТЧ подання не називає.
        if (section.id.includes("#")) continue
        const at = `/presentation/form/elements/${elements.length}/children`
        const rows = section.attributes.filter((a) => !a.service)
        rows.forEach((a, i) => {
          expected.push({ file, pointer: `${at}/${i}/attribute`, id: a.id })
          seen.rows += 1
        })
        elements.push({
          type: "table",
          section: section.name,
          children: rows.map((a) => ({ type: "column", attribute: a.name })),
        })
      }
      layer[file] = { presentation: { form: { elements } } }
    }
    const { references } = await compiled(layer)
    const resolved = new Map(
      references.map((r) => [`${r.from.file} ${r.from.pointer}`, r.to.id])
    )
    for (const { file, pointer, id } of expected) {
      const place = `${file} ${pointer}`
      expect(resolved.get(place), place).toBeDefined()
      expect(id, place).toBe(resolved.get(place))
    }
    for (const [form, count] of Object.entries(seen)) {
      expect(count, form).toBeGreaterThan(0)
    }
  })

  // Такі колонки подання не адресує (спека моделі інтерфейсу §5.1).
  it("is absent on the columns of a standard section", () => {
    const roles = catalog.objects.find((o) => o.name === "OrgRoles")!
    const delta = roles.tabularSections.find((s) => s.name === "delta")!
    const columns = delta.attributes.filter((a) => !a.service)
    expect(names(columns)).toContain("action")
    for (const a of columns) expect(a, a.name).not.toHaveProperty("id")
  })
})
