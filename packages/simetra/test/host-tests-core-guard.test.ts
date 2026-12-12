import { readFileSync, readdirSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src")

// Тести хостів T5/T6 стимулюють клієнта подіями сервера (`serverEvents`), а не
// записом у ядро: інакше переробка запису непомітно змінила б зміст стимулів
// (спека моделі інтерфейсу, Е11). Заборонено кожен шлях до ядра: хендл
// рантайму, джерело ядра в провайдері React, сам модуль ядра і його тип.
const FORBIDDEN =
  /runtimeHandleOf|useCoreSource|CoreSession|data\/runtime\/handle|data\/react\/provider|data\/store\/core["']/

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
    expect(offenders).toEqual([])
  })

  it.each([
    'import { runtimeHandleOf } from "../../data/runtime/handle"',
    'import { useCoreSource } from "simetra/x"',
    'import { DataRuntimeProvider } from "../../data/react/provider"',
    'import { coreInternals } from "../../data/store/core"',
    'import type { CoreSession } from "../types"',
  ])("the matcher catches %s", (line) => {
    expect(FORBIDDEN.test(line)).toBe(true)
  })

  it("the matcher lets the support helpers through", () => {
    expect(
      FORBIDDEN.test(
        'import { seed } from "../../data/store/__tests__/core-support"'
      )
    ).toBe(false)
  })
})
