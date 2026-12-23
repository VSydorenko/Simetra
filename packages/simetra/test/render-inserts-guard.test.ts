import { readdirSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"

/*
 * Страж «рендер не вставляє в DDL текст метаданих без судді»
 * (`docs/architecture/application-sql.md` «Вирази й типи прийнятої таблиці»).
 * Для кожного `schema/render/*.ts` type checker знаходить читання рядкових
 * полів моделі (зокрема деструктуровані й масиви рядків), які не йдуть прямо в
 * функцію лапок. Перелік рівний `RAW` нижче: нове сире читання червоне, доки
 * його полю не названо судді.
 *
 * Чому тест, а не тип: текст у знімку — `string` T0, і тим самим рендером ідуть
 * десятки виразів і типів, які породжує сама платформа.
 *
 * Межа гарантії: страж не бачить рядка, який у рендер приносить функція з
 * іншої теки, закритих переліків (об'єднання літералів), поширення об'єкта
 * (`Object.values`, `...rest`), ключа `Map`, прочитаного обходом, і підтек
 * рендера. Він ловить випадкову регресію, а не навмисний обхід.
 */

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..")
const RENDER = join(PACKAGE, "src", "schema", "render")

/** Функції, після яких рядок — ідентифікатор у лапках чи літерал. */
const QUOTING = new Set([
  "quoteIdent",
  "qualified",
  "qualifiedName",
  "identList",
  "literal",
])

const FORM = "checkDeclaredForms"

/** Сире читання `<функція>: <тип.поле>` → хто судить текст чи чому він не DDL. */
const RAW: Record<string, string> = {
  "renderColumn: PhysicalColumn.type": FORM,
  "renderColumn: PhysicalColumn.default": FORM,
  "renderColumn: PhysicalColumn.generated.expression": FORM,
  "renderTable: PhysicalCheck.expression": FORM,
  "renderIndexKey: PhysicalIndexKey.expression": FORM,
  "renderIndexes: PhysicalTable.indexes.where": FORM,
  // Цілий оператор одиниці: клас і єдиність оператора судить `readSqlUnits`.
  "renderDesiredState: SqlUnit.sql": "readSqlUnits",
  // Імена зібрано в множину схем; у `CREATE SCHEMA` їх бере в лапки `quoteIdent`.
  "renderDesiredState: PhysicalTable.schema": "quoteIdent",
  "renderDesiredState: PhysicalEnumType.schema": "quoteIdent",
  "renderDesiredState: SqlUnit.schema": "quoteIdent",
}

interface Scan {
  files: string[]
  /** Читання рядкових полів моделі, які йдуть прямо в лапки. */
  quoted: number
  raw: string[]
}

function scan(): Scan {
  const files = readdirSync(RENDER)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => join(RENDER, name))
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  })
  const checker = program.getTypeChecker()

  /** Відкритий рядок чи масив рядків; об'єднання літералів — закритий перелік. */
  const isText = (type: ts.Type): boolean => {
    if (type.isUnion()) return type.types.some(isText)
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true
    if (checker.isArrayType(type)) {
      return checker.getTypeArguments(type as ts.TypeReference).some(isText)
    }
    return (type.flags & ts.TypeFlags.String) !== 0
  }

  /** `Тип.поле` оголошення поля поза рендером; інакше — `undefined`. */
  const modelField = (symbol: ts.Symbol | undefined): string | undefined => {
    const declaration = symbol?.declarations?.[0]
    if (declaration === undefined) return undefined
    const file = declaration.getSourceFile()
    if (
      program.isSourceFileDefaultLibrary(file) ||
      file.fileName.startsWith(RENDER.split(sep).join("/"))
    ) {
      return undefined
    }
    if (
      !ts.isPropertySignature(declaration) &&
      !ts.isPropertyAssignment(declaration)
    ) {
      return undefined
    }
    const path: string[] = []
    let node: ts.Node = declaration
    while (!ts.isSourceFile(node)) {
      if (ts.isPropertySignature(node) || ts.isPropertyAssignment(node)) {
        path.unshift(node.name.getText())
      } else if (
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isVariableDeclaration(node)
      ) {
        path.unshift(node.name.getText())
        break
      }
      node = node.parent
    }
    return path.join(".")
  }

  /** Поле, яке читає вираз: `x.f`, `x["f"]` чи деструктуроване ім'я. */
  const fieldOf = (node: ts.Node): string | undefined => {
    if (ts.isPropertyAccessExpression(node)) {
      return modelField(checker.getSymbolAtLocation(node.name))
    }
    if (ts.isElementAccessExpression(node)) {
      return modelField(checker.getSymbolAtLocation(node.argumentExpression))
    }
    if (!ts.isIdentifier(node) || ts.isBindingElement(node.parent)) {
      return undefined
    }
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node)
    const element = symbol?.valueDeclaration
    if (
      element === undefined ||
      !ts.isBindingElement(element) ||
      !ts.isObjectBindingPattern(element.parent)
    ) {
      return undefined
    }
    return modelField(
      checker
        .getTypeAtLocation(element.parent)
        .getProperty((element.propertyName ?? element.name).getText())
    )
  }

  const callee = (node: ts.CallExpression) =>
    ts.isIdentifier(node.expression) ? node.expression.text : undefined

  /** `quoteIdent(x)` або `x.map(quoteIdent)`. */
  const isQuoted = (node: ts.Node): boolean => {
    const { parent } = node
    if (
      ts.isCallExpression(parent) &&
      parent.arguments.includes(node as ts.Expression)
    ) {
      return QUOTING.has(callee(parent) ?? "")
    }
    if (!ts.isPropertyAccessExpression(parent) || parent.name.text !== "map") {
      return false
    }
    const call = parent.parent
    const by = ts.isCallExpression(call) ? call.arguments[0] : undefined
    return by !== undefined && ts.isIdentifier(by) && QUOTING.has(by.text)
  }

  /** Значення лише порівнюють чи перевіряють на наявність. */
  const isCondition = (node: ts.Node): boolean => {
    const { parent } = node
    if (ts.isIfStatement(parent)) return parent.expression === node
    if (ts.isConditionalExpression(parent)) return parent.condition === node
    if (ts.isPropertyAccessExpression(parent))
      return parent.name.text === "length"
    if (!ts.isBinaryExpression(parent)) return false
    const operator = parent.operatorToken.kind
    return (
      operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      operator === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      (operator === ts.SyntaxKind.AmpersandAmpersandToken &&
        parent.left === node)
    )
  }

  /**
   * Підпис оператора (властивість `object`), ключ `Map` чи текст винятку — не
   * DDL. Змінна для підпису не звільнена: її вставили б і в текст оператора.
   */
  const isLabel = (node: ts.Node): boolean => {
    for (let at = node; !ts.isSourceFile(at); at = at.parent) {
      const { parent } = at
      if (ts.isThrowStatement(at)) return true
      if (ts.isPropertyAssignment(at) && at.name.getText() === "object") {
        return true
      }
      if (ts.isNewExpression(at) && at.expression.getText() === "Map") {
        return true
      }
      if (
        ts.isCallExpression(parent) &&
        parent.arguments.includes(at as ts.Expression) &&
        ts.isPropertyAccessExpression(parent.expression) &&
        parent.expression.name.text === "get"
      ) {
        return true
      }
    }
    return false
  }

  const owner = (node: ts.Node): string => {
    let name = "module"
    for (let at = node; !ts.isSourceFile(at); at = at.parent) {
      if (
        (ts.isFunctionDeclaration(at) || ts.isVariableDeclaration(at)) &&
        at.name !== undefined
      ) {
        name = at.name.getText()
      }
    }
    return name
  }

  let quoted = 0
  const raw = new Set<string>()
  const visit = (node: ts.Node): void => {
    const field = fieldOf(node)
    if (field !== undefined && isText(checker.getTypeAtLocation(node))) {
      if (isQuoted(node)) quoted++
      else if (!isCondition(node) && !isLabel(node)) {
        raw.add(`${owner(node)}: ${field}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  for (const file of files) visit(program.getSourceFile(file)!)
  return {
    files: files.map((file) => relative(RENDER, file)).sort(),
    quoted,
    raw: [...raw].sort(),
  }
}

describe("metadata text in rendered DDL", () => {
  let found: Scan

  beforeAll(() => {
    found = scan()
  }, 60_000)

  it("the scan sees the renderer and its quoted names", () => {
    expect(found.files).toContain("statements.ts")
    expect(found.quoted).toBeGreaterThan(0)
  })

  it("is inserted verbatim only where a judge is named", () => {
    expect(found.raw).toEqual(Object.keys(RAW).sort())
  })
})
