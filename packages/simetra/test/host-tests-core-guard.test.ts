import { readFileSync, readdirSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src")

// Тести хостів T5/T6 стимулюють клієнта подіями сервера (`serverEvents`), а не
// записом у ядро: інакше переробка запису непомітно змінила б зміст стимулів
// (спека моделі інтерфейсу, Е11). Хендл рантайму — єдиний шлях до ядра.
const FORBIDDEN = /runtimeHandleOf|data\/runtime\/handle/

// Файли, що ще тримають хендл через тест без шляху сервера: перегляд `spec`,
// який хост просить у ядра, сервер не бачить (routes.test.ts, перевірка
// «хост просить те саме, що втримав loader»). Список лише скорочується.
const KNOWN_EXCEPTIONS = new Set(["shell/__tests__/support.ts"])

function hostTestFiles(): string[] {
  return ["ui", "shell"].flatMap((tier) =>
    readdirSync(join(SRC, tier), { recursive: true, encoding: "utf8" })
      .map((file) => join(SRC, tier, file))
      .filter(
        (file) => /[\\/]__tests__[\\/]/.test(file) && /\.tsx?$/.test(file)
      )
  )
}

describe("host tests do not reach the data core", () => {
  it("no file under ui/**/__tests__ and shell/**/__tests__ imports the runtime handle", () => {
    const files = hostTestFiles()
    // Сторож, що нічого не знайшов, зеленів би даремно.
    expect(files.length).toBeGreaterThan(10)
    const offenders = files
      .filter((file) => FORBIDDEN.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file).replaceAll("\\", "/"))
      .filter((file) => !KNOWN_EXCEPTIONS.has(file))
    expect(offenders).toEqual([])
  })

  it("every known exception still needs its exception", () => {
    for (const file of KNOWN_EXCEPTIONS)
      expect(FORBIDDEN.test(readFileSync(join(SRC, file), "utf8"))).toBe(true)
  })
})
