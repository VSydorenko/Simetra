import ts from "typescript"

/** Розібрані файли реального lib, спільні для всіх перевірок типів у файлі тестів. */
const LIB_SOURCES = new Map<string, ts.SourceFile>()

/**
 * Перевірка типів віртуальних файлів (ключ — абсолютний шлях) суворими
 * прапорцями споживача з реальним lib; імпорти поза ними читаються з диска.
 */
export function typeDiagnostics(
  files: ReadonlyMap<string, string>,
  root: string
): readonly ts.Diagnostic[] {
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    isolatedModules: true,
    verbatimModuleSyntax: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  }
  const host = ts.createCompilerHost(options)
  const { getSourceFile, fileExists, readFile } = host
  host.getSourceFile = (name, languageVersion, ...rest) => {
    if (files.has(name))
      return ts.createSourceFile(name, files.get(name)!, languageVersion)
    // Розбір реального lib — секунди; без кешу кожен виклик платить його
    // наново, а перший тест упирається в таймаут під навантаженням.
    let source = LIB_SOURCES.get(name)
    if (!source) {
      source = getSourceFile.call(host, name, languageVersion, ...rest)
      if (source) LIB_SOURCES.set(name, source)
    }
    return source
  }
  host.fileExists = (name) => files.has(name) || fileExists.call(host, name)
  // Без цього розв'язання модуля не бачить віртуальної теки.
  host.directoryExists = () => true
  host.readFile = (name) => files.get(name) ?? readFile.call(host, name)
  const program = ts.createProgram([root], options, host)
  return ts.getPreEmitDiagnostics(program)
}
