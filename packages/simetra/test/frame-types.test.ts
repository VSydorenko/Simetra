import { fileURLToPath } from "node:url"
import { join } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { typeDiagnostics } from "./typecheck"

/** Віртуальна тека поруч із `src`: споживач імпортує справжній вхід. */
const DIR = fileURLToPath(new URL("./__virtual__/", import.meta.url))

const NAMES = `export interface InterfaceCodeNames {
  components: never
  handlers: never
  listViews: never
  pages: never
  icons: "book" | "file-text"
  subsystems: "Menu" | "Sales"
}`

const diagnosticsOf = (...lines: string[]) => {
  const root = join(DIR, "frame-consumer.ts")
  return typeDiagnostics(
    new Map([
      [join(DIR, "interface-names.d.ts"), NAMES],
      [
        root,
        [
          'import { createElement } from "react"',
          'import { Book, FileText } from "lucide-react"',
          'import type { ClientCatalog } from "simetra/model"',
          'import { AppFrame, FrameBar, FrameMenu, HomeSections, defineFrame, usePlace, useSections } from "simetra/shell"',
          'import type { InterfaceCodeNames } from "./interface-names"',
          "declare const catalog: ClientCatalog",
          "const signOut = () => Promise.resolve({ ok: true })",
          ...lines,
        ].join("\n"),
      ],
    ]),
    root
  ).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
}

const define = (name: string, options: string) =>
  `export const ${name} = defineFrame<InterfaceCodeNames>(catalog, ${options})`
const ICONS = 'icons: { book: Book, "file-text": FileText }'

// Одна програма на перевірку: розбір типів React і роутера — секунди.
describe(
  "the frame in the types of an application",
  { timeout: 60_000 },
  () => {
    it("compiles whole, in parts and with only the hooks", () => {
      const found = diagnosticsOf(
        define("frame", `{ menu: "Menu", ${ICONS} }`),
        `export const whole = createElement(AppFrame, {
        frame, onSignOut: signOut, user: { subject: "s", name: "n" }, notice: "old",
      }, "page")`,
        `export const parts = [
        createElement(FrameMenu, { frame, onSignOut: signOut, open: true, onClose: () => {} }),
        createElement(FrameBar, { frame, menuOpen: true, onMenu: () => {} }),
        createElement(HomeSections, { frame }),
      ]`,
        `export function OnlyHooks() {
        const { page, section, object } = usePlace(frame)
        const texts: string[] = useSections(frame).flatMap((one) =>
          one.items.map((item) => item.type === "subsystem" ? item.name : item.title + item.href)
        )
        return [page, section, object?.title, ...texts].join()
      }`
      )
      expect(found).toEqual([])
    })

    it("does not compile with a missing icon or an unknown menu", () => {
      const found = diagnosticsOf(
        define("iconless", "{ icons: { book: Book } }"),
        define("nowhere", `{ menu: "Nope", ${ICONS} }`)
      )
      expect(found).toHaveLength(2)
      expect(found[0]).toContain("file-text")
      expect(found[1]).toContain("Nope")
    })
  }
)
