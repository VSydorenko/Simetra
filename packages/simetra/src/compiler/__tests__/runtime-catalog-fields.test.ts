import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  emitEntityTypes,
  type CompiledModel,
} from "simetra/compiler"
import {
  KIND_REGISTRY,
  SECTIONS_KEY,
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
} from "./fixtures/rights"
import { expectClean } from "./helpers"

/**
 * Поля записів каталогу рантайму проти інших виходів тієї самої моделі.
 * Домен дає скоуплені об'єкти, документ, пари, ТЧ, стандартну ТЧ «Ролей»,
 * копії носіїв прав і регістри.
 */
let model: CompiledModel
let catalog: RuntimeCatalog
beforeAll(async () => {
  const result = await compileRights(
    policyDomain(
      writeRoles(),
      adminRoles(),
      commandCoreLayer(),
      postingK3Layer()
    )
  )
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  model = result.model!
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
        names(register.movements.columns).sort()
      )
      seen.registers += 1
    }
    // Без цього рівність мовчки пройшла б на домені без потрібних форм.
    for (const [form, count] of Object.entries(seen)) {
      expect(count, form).toBeGreaterThan(0)
    }
  })
})
