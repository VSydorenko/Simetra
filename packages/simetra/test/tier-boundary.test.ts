import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ESLint } from "eslint"
import { beforeAll, describe, expect, it } from "vitest"

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..")
const eslint = new ESLint({ cwd: PKG })

// Перший lintText вантажить конфіг пакета з typescript-eslint і пакетом
// `typescript` — разова ціна процесу (0,6 с у спокої, до 4,7 с під повним
// `pnpm test`), а не перевірки межі. Тайм-аут тесту має міряти тест,
// тому холодний старт винесено в хук зі своїм запасом.
// Файл із src/data прогріває ще й projectService typescript-eslint.
beforeAll(async () => {
  for (const file of ["src/model/index.ts", "src/data/__fixture.ts"])
    await eslint.lintText("", { filePath: join(PKG, file), warnIgnored: true })
}, 60_000)
// Таблицю ярусів тест тримає сам, а не імпортує з конфігу: інакше ярус,
// що випав із конфігу, випав би й з тесту.
const TIERS = ["model", "compiler", "schema", "server", "data", "ui", "shell"]

// Фікстура поза `allowDefaultProject` дає `Parsing error` з `ruleId: null`;
// хелпер, що фільтрує за ruleId, тоді мовчки повертає [] — і кейс «дозволено»
// зеленіє без жодної перевірки. Тому будь-яка фатальна помилка — виняток.
async function lint(code: string, file: string) {
  const [result] = await eslint.lintText(code, {
    filePath: join(PKG, file),
    warnIgnored: true,
  })
  const messages = result?.messages ?? []
  const broken = messages.filter((m) => m.fatal || m.ruleId === null)
  if (broken.length > 0)
    throw new Error(
      `${file}: lint did not run: ${broken.map((m) => m.message).join("; ")}`
    )
  return messages
}
async function byRule(rule: string, code: string, file: string) {
  return (await lint(code, file))
    .filter((m) => m.ruleId === rule)
    .map((m) => m.message)
}
const restricted = (code: string, file: string) =>
  byRule("no-restricted-imports", code, file)
const purity = (code: string, file: string) =>
  byRule("@typescript-eslint/no-restricted-imports", code, file)
const props = (code: string, file: string) =>
  byRule("no-restricted-properties", code, file)
// Правило пакета `simetra/eslint`, увімкнене зоною T5
const iface = (rule: string, code: string, file: string) =>
  byRule(`simetra/${rule}`, code, file)
async function ruleIds(code: string, file: string): Promise<string[]> {
  return (await lint(code, file)).flatMap((m) => (m.ruleId ? [m.ruleId] : []))
}
const importOf = (s: string) =>
  `import { probe } from "${s}"\nexport const used = probe\n`

/** Пакети й входи, яких немає в переліку T5: зона моделі відмовляє їм теж. */
const T5_REFUSED = [
  "next-themes",
  "clsx",
  "@tanstack/react-router",
  "@tanstack/react-form",
  "@tanstack/react-virtual-core",
  "react-dom/client",
  "@base-ui/react",
  "@base-ui/react/input",
  "@base-ui/react/checkbox",
  "lucide-react/dynamic",
  "zod",
  "pg",
  "centrifuge",
  "simetra/compiler",
  "simetra/schema",
  "simetra/server",
  "simetra/shell",
  "simetra/data/supabase",
  "simetra/data/centrifugo",
  "simetra/data/react/x",
  "simetra/model/x",
  "simetra/ui",
  "simetra/ui/model/x",
  // Бібліотека календаря — лише у вході `simetra/ui/calendar`.
  "react-aria-components",
  "@internationalized/date",
  "simetra/ui/calendar",
]

describe("tier zones", () => {
  it("rejects every higher tier, bare form", async () => {
    for (let i = 0; i < TIERS.length; i++) {
      for (let j = i + 1; j < TIERS.length; j++) {
        const msgs = await restricted(
          importOf(`simetra/${TIERS[j]}`),
          `src/${TIERS[i]}/__fixture.ts`
        )
        expect(msgs, `${TIERS[i]} -> simetra/${TIERS[j]}`).toHaveLength(1)
        expect(msgs[0]).toContain("Tier zone")
      }
    }
  })

  it("rejects every higher tier, relative forms", async () => {
    for (let i = 0; i < TIERS.length; i++) {
      for (let j = i + 1; j < TIERS.length; j++) {
        const tier = TIERS[i]
        const up = TIERS[j]
        const cases: [string, string][] = [
          [`../${up}`, `src/${tier}/__fixture.ts`],
          [`../${up}/x`, `src/${tier}/__fixture.ts`],
          [`../../../${up}`, `src/${tier}/a/b/__fixture.ts`],
          [`../../../../src/${up}`, `src/${tier}/a/b/__fixture.ts`],
          [`./../${up}`, `src/${tier}/__fixture.ts`],
        ]
        for (const [spec, file] of cases) {
          const msgs = await restricted(importOf(spec), file)
          expect(msgs, `${file}: ${spec}`).toHaveLength(1)
          expect(msgs[0]).toContain("Tier zone")
        }
      }
    }
  })

  it("allows lower tiers and own tier", async () => {
    for (let i = 0; i < TIERS.length; i++) {
      for (let j = 0; j < i; j++) {
        const file = `src/${TIERS[i]}/__fixture.ts`
        // data і ui не імпортують server попри нижчий ярус (ADR-0065)
        if (TIERS[j] === "server" && (TIERS[i] === "data" || TIERS[i] === "ui"))
          continue
        expect(
          await restricted(importOf(`simetra/${TIERS[j]}`), file),
          `${TIERS[i]} -> simetra/${TIERS[j]}`
        ).toEqual([])
        expect(
          await restricted(importOf(`../${TIERS[j]}/x`), file),
          `${TIERS[i]} -> ../${TIERS[j]}/x`
        ).toEqual([])
      }
    }
    // Реальна тека T0 `schemas` не збігається з ярусом `schema`.
    expect(
      await restricted(
        importOf("../schemas/catalog"),
        "src/model/a/__fixture.ts"
      ),
      "model/schemas is not tier schema"
    ).toEqual([])
    expect(
      await restricted(importOf("./local"), "src/model/__fixture.ts"),
      "own-folder import"
    ).toEqual([])
  })

  it("same imports outside tier folders are clean", async () => {
    expect(
      await restricted(importOf("simetra/shell"), "test/__fixture.ts"),
      "bare from test"
    ).toEqual([])
    expect(
      await restricted(importOf("../src/shell"), "test/__fixture.ts"),
      "relative from test"
    ).toEqual([])
  })

  it("type imports and re-exports are covered", async () => {
    const file = "src/model/__fixture.ts"
    const codes = [
      `import type { X } from "simetra/compiler"\nexport type Y = X\n`,
      `export { X } from "../compiler"\n`,
      `export * from "../compiler"\n`,
    ]
    for (const code of codes) {
      expect(await restricted(code, file), code).toHaveLength(1)
    }
  })

  it("tsx files are covered", async () => {
    expect(
      await restricted(importOf("simetra/shell"), "src/ui/__fixture.tsx"),
      "tsx in ui"
    ).toHaveLength(1)
  })

  it("ui rejects router, host framework and data-engine libraries", async () => {
    const file = "src/ui/__fixture.ts"
    for (const spec of [
      "@tanstack/react-router",
      "@tanstack/react-start/server",
      "@tanstack/react-db",
      "@tanstack/react-query",
      "next/link",
      "@supabase/supabase-js",
    ]) {
      const msgs = await restricted(importOf(spec), file)
      expect(msgs, spec).toHaveLength(1)
      expect(msgs[0]).toContain("Framework boundary")
    }
    // Лише ярусне правило: схожі назви воно не чіпає, а перелік T5
    // (`t5.external-import`) відмовляє їм окремо.
    for (const spec of ["react", "react-dom/client", "next-themes"]) {
      expect(await restricted(importOf(spec), file), spec).toEqual([])
    }
  })

  // Правила зони T5 (`docs/architecture/client-data.md` «Швидкодія»): кожне — негативний тест на .ts і .tsx
  // і позитивний у теці списку, де це дозволено.
  describe("T5 lint rules", () => {
    const syntax = (code: string, file: string) =>
      byRule("no-restricted-syntax", code, file)
    const network = (code: string, file: string) =>
      iface("no-direct-network", code, file)
    const optimistic = (code: string, file: string) =>
      iface("no-use-optimistic", code, file)
    const scroll = (code: string, file: string) =>
      iface("scroll-only-in-list", code, file)
    const hydration = (code: string, file: string) =>
      iface("no-suppress-hydration-warning", code, file)
    const random = (code: string, file: string) =>
      iface("no-math-random", code, file)
    const EXTS = ["ts", "tsx"] as const
    const ui = (ext: string) => `src/ui/__fixture.${ext}`
    const list = (ext: string) => `src/ui/list/__fixture.${ext}`
    // `.ts` без JSX пише атрибути через createElement, `.tsx` — через JSX.
    const jsx = (attr: string) =>
      `export const a = <div ${attr}={() => {}} />\n`
    const create = (attr: string) =>
      `import { createElement } from "react"\nexport const a = createElement("div", { ${attr}: () => {} })\n`
    const reactCreate = (attr: string) =>
      `import React from "react"\nexport const a = React.createElement("div", { ${attr}: () => {} })\n`

    // Роутер, рушії даних і host-фреймворк у T5 заборонені (межа фреймворку,
    // AGENTS.md); дозвільний перелік бібліотек — «T5 import list» нижче.
    it.each(
      EXTS.flatMap((ext) =>
        [
          "@tanstack/react-router",
          "@tanstack/react-start",
          "@tanstack/react-query",
          "@tanstack/react-db",
        ].map((spec) => [spec, ext])
      )
    )("rejects %s in T5 (.%s)", async (spec, ext) => {
      expect(await restricted(importOf(spec), ui(ext))).toHaveLength(1)
    })

    it.each(EXTS)(
      "rejects @tanstack/react-virtual outside the list (.%s)",
      async (ext) => {
        const code = importOf("@tanstack/react-virtual")
        expect(await scroll(code, ui(ext))).toHaveLength(1)
        expect(
          await scroll(code, `src/ui/other/__fixture.${ext}`)
        ).toHaveLength(1)
        expect(await scroll(code, list(ext))).toEqual([])
        expect(await restricted(code, list(ext))).toEqual([])
      }
    )

    it.each(EXTS)(
      "keeps the other T5 import bans inside the list (.%s)",
      async (ext) => {
        expect(
          await restricted(importOf("@tanstack/react-router"), list(ext))
        ).toHaveLength(1)
        expect(
          await restricted(importOf("simetra/shell"), list(ext))
        ).toHaveLength(1)
        expect(
          await restricted(importOf("../x/../server"), list(ext))
        ).not.toEqual([])
      }
    )

    it.each(EXTS)("rejects useOptimistic from react (.%s)", async (ext) => {
      const code = `import { useOptimistic } from "react"\nexport const used = useOptimistic\n`
      for (const file of [ui(ext), list(ext)])
        expect(await optimistic(code, file), file).toHaveLength(1)
      expect(
        await optimistic(
          `import { useState } from "react"\nexport const used = useState\n`,
          ui(ext)
        )
      ).toEqual([])
    })

    it.each(EXTS)(
      "rejects fetch, XMLHttpRequest, WebSocket and EventSource (.%s)",
      async (ext) => {
        for (const name of [
          "fetch",
          "XMLHttpRequest",
          "WebSocket",
          "EventSource",
        ]) {
          const code = `export const used = ${name}\n`
          for (const file of [ui(ext), list(ext)])
            expect(await network(code, file), `${name} ${file}`).toHaveLength(1)
          expect(await network(code, `src/shell/__fixture.${ext}`)).toEqual([])
        }
      }
    )

    it.each(EXTS)("rejects Math.random (.%s)", async (ext) => {
      const code = "export const used = Math.random()\n"
      for (const file of [ui(ext), list(ext)])
        expect(await random(code, file), file).toHaveLength(1)
      expect(await random(code, `src/shell/__fixture.${ext}`)).toEqual([])
    })

    it.each([
      ["onScroll", "JSX", jsx],
      ["onScroll", "createElement", create],
      ["onScroll", "React.createElement", reactCreate],
    ] as const)(
      "rejects %s as %s props outside the list",
      async (attr, _, make) => {
        for (const ext of make === jsx ? (["tsx"] as const) : EXTS) {
          const code = make(attr)
          expect(await scroll(code, ui(ext)), ext).toHaveLength(1)
          expect(
            await scroll(code, `src/ui/other/__fixture.${ext}`),
            ext
          ).toHaveLength(1)
          expect(await scroll(code, list(ext)), `list ${ext}`).toEqual([])
        }
      }
    )

    it.each(EXTS)(
      'rejects addEventListener("scroll") outside the list (.%s)',
      async (ext) => {
        const code = `export const f = (n: HTMLElement) => n.addEventListener("scroll", () => {})\n`
        expect(await scroll(code, ui(ext))).toHaveLength(1)
        expect(await scroll(code, list(ext))).toEqual([])
        expect(
          await scroll(
            `export const f = (n: HTMLElement) => n.addEventListener("click", () => {})\n`,
            ui(ext)
          )
        ).toEqual([])
      }
    )

    it.each(EXTS)(
      "rejects useOptimistic via namespace or member access (.%s)",
      async (ext) => {
        for (const code of [
          `import React from "react"\nexport const used = React.useOptimistic\n`,
          `import * as R from "react"\nexport const used = R.useOptimistic\n`,
        ])
          for (const file of [ui(ext), list(ext)])
            expect(await optimistic(code, file), file).toHaveLength(1)
        expect(
          await optimistic(
            `import * as R from "react"\nexport const used = R.useState\n`,
            ui(ext)
          )
        ).toEqual([])
        expect(
          await optimistic(
            `import React from "react"\nexport const used = React.useOptimistic\n`,
            `src/shell/__fixture.${ext}`
          )
        ).toEqual([])
      }
    )

    it.each(EXTS)(
      "rejects network globals via globalThis, window and self (.%s)",
      async (ext) => {
        for (const obj of ["globalThis", "window", "self"])
          for (const name of [
            "fetch",
            "XMLHttpRequest",
            "WebSocket",
            "EventSource",
          ]) {
            const code = `export const used = ${obj}.${name}\nexport const made = new ${obj}.${name}("x")\n`
            for (const file of [ui(ext), list(ext)])
              expect(
                await network(code, file),
                `${obj}.${name} ${file}`
              ).toHaveLength(2)
            expect(await network(code, `src/shell/__fixture.${ext}`)).toEqual(
              []
            )
          }
        expect(
          await network(`export const used = window.location\n`, ui(ext))
        ).toEqual([])
      }
    )

    it("the real VirtualList and tests stay clean under the T5 rules", async () => {
      const { readFileSync } = await import("node:fs")
      const file = "src/ui/list/virtual-list.ts"
      const code = readFileSync(join(PKG, file), "utf8")
      for (const target of [file, "src/ui/__tests__/__fixture.ts"])
        expect(
          (await ruleIds(code, target)).filter(
            (id) => id.startsWith("simetra/") || id === "no-restricted-syntax"
          ),
          target
        ).toEqual([])
    })

    it("rejects suppressHydrationWarning everywhere in ui, JSX and createElement", async () => {
      const attr = "suppressHydrationWarning"
      for (const file of [ui("tsx"), list("tsx")])
        expect(await hydration(jsx(attr), file), file).toHaveLength(1)
      for (const ext of EXTS)
        for (const file of [ui(ext), list(ext)])
          expect(await hydration(create(attr), file), file).toHaveLength(1)
    })

    it.each(EXTS)(
      "keeps the standard-column selectors in ui and its list (.%s)",
      async (ext) => {
        const code = `export const r = (o: { standard: string }) => o.standard === "x"\n`
        for (const file of [ui(ext), list(ext)])
          expect(await syntax(code, file), file).toHaveLength(1)
      }
    )

    it.each(EXTS)(
      "keeps the identity selectors in ui and its list (.%s)",
      async (ext) => {
        const code = "export const r = (name: string) => `table:${name}`\n"
        for (const file of [ui(ext), list(ext)])
          expect(await syntax(code, file), file).toHaveLength(1)
      }
    )

    it.each(EXTS)(
      "a T5 selector does not replace the standard-column rule (.%s)",
      async (ext) => {
        const code = `export const r = (o: { standard: string }) => o.standard === "x"\nexport const f = (n: HTMLElement) => n.addEventListener("scroll", () => {})\n`
        expect(await syntax(code, ui(ext))).toHaveLength(1)
        expect(await scroll(code, ui(ext))).toHaveLength(1)
      }
    )

    it("tests under ui are exempt from the T5 syntax rules", async () => {
      const file = "src/ui/__tests__/__fixture.ts"
      expect(await scroll(create("onScroll"), file)).toEqual([])
      // Правила інтерфейсу судять production-код, тож і імпорти тестів вільні
      const code = `import { useOptimistic } from "react"\nimport { probe } from "@tanstack/react-virtual"\nexport const used = [useOptimistic, probe]\n`
      expect(await restricted(code, file)).toEqual([])
      expect(await optimistic(code, file)).toEqual([])
      expect(await scroll(code, file)).toEqual([])
    })
  })

  it("framework libraries are legal in shell", async () => {
    expect(
      await restricted(
        importOf("@tanstack/react-router"),
        "src/shell/__fixture.ts"
      )
    ).toEqual([])
  })

  // Межу data → server уже тримає `SERVER_MESSAGE`; кейс фіксує, що T4 бере
  // клас саме з T0 і що імпорт із server лишається відмовою після переїзду.
  it("data takes CommandFailure from model; from server it is refused", async () => {
    expect(
      await restricted(
        `import { CommandFailure } from "simetra/model"`,
        "src/data/__fixture.ts"
      )
    ).toEqual([])
    const refused = await restricted(
      `import { CommandFailure } from "simetra/server"`,
      "src/data/__fixture.ts"
    )
    expect(refused).toHaveLength(1)
  })

  it("server no longer exports CommandFailure; model does", async () => {
    expect("CommandFailure" in (await import("simetra/server"))).toBe(false)
    expect(typeof (await import("simetra/model")).CommandFailure).toBe(
      "function"
    )
    expect((await import("simetra/model")).ZERO_UUID).toBe(
      "00000000-0000-0000-0000-000000000000"
    )
  })

  it("no zone is ignored", async () => {
    for (const t of TIERS) {
      expect(
        await eslint.isPathIgnored(join(PKG, `src/${t}/__fixture.ts`)),
        t
      ).toBe(false)
    }
  })

  it("model imports only zod", async () => {
    const file = "src/model/__fixture.ts"
    for (const spec of ["zod", "zod/v4", "./local", "../model/x"]) {
      expect(await purity(importOf(spec), file), spec).toEqual([])
    }
    for (const spec of [
      "react",
      "node:fs",
      "fs",
      "@supabase/supabase-js",
      "jsonc-parser",
    ]) {
      const msgs = await purity(importOf(spec), file)
      expect(msgs, spec).toHaveLength(1)
      expect(msgs[0]).toContain("T0 purity")
    }
  })

  it("model tests may use node", async () => {
    expect(
      await purity(importOf("node:fs"), "src/model/__tests__/__fixture.ts")
    ).toEqual([])
  })

  it("compiler uses no node api", async () => {
    const file = "src/compiler/__fixture.ts"
    for (const spec of ["node:fs", "node:path", "fs", "path", "node:crypto"]) {
      const msgs = await purity(importOf(spec), file)
      expect(msgs, spec).toHaveLength(1)
      expect(msgs[0]).toContain("T1 purity")
    }
    expect(await purity(importOf("zod"), file)).toEqual([])
    expect(
      await purity(importOf("node:fs"), "src/compiler/__tests__/__fixture.ts")
    ).toEqual([])
  })

  it("production sources import neither pg nor pg-delta", async () => {
    // Рушій схеми й читачі бази живуть у @simetrajs/designer (рішення Д5):
    // рантайм-пакет не тягне драйвер бази й двигун навіть типами
    for (const code of [
      'import pg from "pg"\nexport const used = pg\n',
      'import type pg from "pg"\nexport type Used = pg.Pool\n',
      'import pool from "pg/lib/pool"\nexport const used = pool\n',
      'import { parseId } from "@supabase/pg-delta"\nexport const used = parseId\n',
      'import { resolveView } from "@supabase/pg-delta/policy"\nexport const used = resolveView\n',
    ])
      for (const file of [
        "src/schema/engine/x.ts",
        "src/server/x.ts",
        "src/model/x.ts",
        "src/compiler/x.ts",
      ])
        expect(await ruleIds(code, file), `${file}: ${code}`).toContain(
          "@typescript-eslint/no-restricted-imports"
        )
    expect(
      await ruleIds(
        'import pg from "pg"\nexport const used = pg\n',
        "src/schema/__tests__/x.db.test.ts"
      )
    ).toEqual([])
    expect(
      await ruleIds(importOf("pg-query-emscripten"), "src/schema/engine/x.ts")
    ).toEqual([])
  })

  // Better Auth і kysely — лише тестова залежність `simetra`:
  // production-джерело, що їх імпортує, зламалося б у споживача
  it("production sources import neither better-auth nor kysely", async () => {
    for (const spec of [
      "better-auth",
      "better-auth/db/migration",
      "better-auth/plugins",
      "kysely",
      "kysely/helpers/postgres",
    ])
      for (const file of [
        "src/schema/engine/x.ts",
        "src/server/x.ts",
        "src/model/x.ts",
        "src/compiler/x.ts",
        "src/data/__fixture.ts",
      ])
        expect(
          await ruleIds(importOf(spec), file),
          `${file}: ${spec}`
        ).toContain("@typescript-eslint/no-restricted-imports")
    expect(
      await ruleIds(
        importOf("better-auth"),
        "src/schema/__tests__/x.db.test.ts"
      )
    ).toEqual([])
    expect(
      await ruleIds(importOf("kysely-like"), "src/schema/engine/x.ts")
    ).toEqual([])
  })

  it("data and ui do not import server", async () => {
    for (const tier of ["data", "ui"])
      for (const spec of ["simetra/server", "../server/x", "../server"]) {
        const msgs = await restricted(
          importOf(spec),
          `src/${tier}/__fixture.ts`
        )
        expect(msgs, `${tier}: ${spec}`).toHaveLength(1)
        expect(msgs[0]).toContain("must not import simetra/server")
      }
  })

  it("server imports only local files, model, zod and async_hooks", async () => {
    const file = "src/server/__fixture.ts"
    for (const spec of [
      "simetra/compiler",
      "simetra/schema",
      "../compiler/x",
      "../schema/x",
      "../model/x",
      // `./` з виходом угору — той самий вихід з теки, що й `../model`:
      // вбудував би другу копію T0 у `dist/server`.
      "./../model/x",
      "./a/../../model/x",
      "./a/../b",
      "node:fs",
      "pg",
    ]) {
      const msgs = await ruleIds(importOf(spec), file)
      expect(msgs, spec).toContain("@typescript-eslint/no-restricted-imports")
    }
    for (const spec of [
      "./x",
      "./a/b",
      "./x.js",
      "node:async_hooks",
      "zod",
      "simetra/model",
    ]) {
      expect(await purity(importOf(spec), file), spec).toEqual([])
    }
    expect(
      await purity(importOf("node:fs"), "src/server/__tests__/__fixture.ts")
    ).toEqual([])
  })

  // Вхід `simetra/server/signals` — частина T3: та сама ярусна межа й та
  // сама чистота (WebCrypto — глобал, а не `node:crypto`), а `../` з теки
  // входу вбудував би в `dist/server/signals` другу копію рантайму.
  it("server/signals is T3: refused below and from data/ui, pure inside", async () => {
    for (const tier of ["model", "compiler", "schema"]) {
      const msgs = await restricted(
        importOf("simetra/server/signals"),
        `src/${tier}/__fixture.ts`
      )
      expect(msgs, tier).toHaveLength(1)
      expect(msgs[0]).toContain("Tier zone")
    }
    for (const tier of ["data", "ui"]) {
      const msgs = await restricted(
        importOf("simetra/server/signals"),
        `src/${tier}/__fixture.ts`
      )
      expect(msgs, tier).toHaveLength(1)
      expect(msgs[0]).toContain("must not import simetra/server")
    }
    const file = "src/server/signals/__fixture.ts"
    for (const spec of ["node:crypto", "../runtime", "simetra/server", "pg"]) {
      const msgs = await ruleIds(importOf(spec), file)
      expect(msgs, spec).toContain("@typescript-eslint/no-restricted-imports")
    }
    for (const spec of ["./grant", "simetra/model", "zod"])
      expect(await purity(importOf(spec), file), spec).toEqual([])
  })

  // Ненормалізований шлях (`..` після звичайного сегмента) обходив ярусний
  // regex, що бачить лише `..` на початку.
  it.each([
    ["src/data/__fixture.ts", "./a/../../server/x"],
    ["src/compiler/__fixture.ts", "./a/../../server/x"],
    ["src/model/runtime/__fixture.ts", "./x/../../../compiler/x"],
    ["src/shell/__fixture.ts", "./a/../b"],
  ])("%s: non-normalized %s is refused", async (file, spec) => {
    const msgs = await restricted(importOf(spec), file)
    expect(msgs, spec).toHaveLength(1)
    expect(msgs[0]).toContain("normalized relative path")
  })

  // `.` і порожні сегменти обходили регекс, що бачить лише початковий `../`.
  it.each([
    ["src/data/__fixture.ts", ".././model"],
    ["src/data/__fixture.ts", "././../model"],
    ["src/data/__fixture.ts", "..//model"],
    ["src/data/__fixture.ts", "../../src/./model"],
    ["src/data/__fixture.ts", "./.././model"],
    ["src/ui/__fixture.ts", ".././data/x"],
  ])("%s: dot or empty segment %s is refused", async (file, spec) => {
    const msgs = await restricted(importOf(spec), file)
    expect(msgs, spec).toHaveLength(1)
    expect(msgs[0]).toContain("normalized relative path")
  })

  it("plain ./x and ../x stay allowed in src/data/runtime", async () => {
    for (const spec of ["./x", "../x"]) {
      expect(
        await restricted(importOf(spec), "src/data/runtime/__fixture.ts"),
        spec
      ).toEqual([])
      expect(
        await purity(importOf(spec), "src/data/runtime/__fixture.ts"),
        spec
      ).toEqual([])
    }
  })

  it("namespace import of @tanstack/db is refused in src/data", async () => {
    const code = `import * as db from "@tanstack/db"\nexport const used = db\n`
    for (const file of [
      "src/data/__fixture.ts",
      "src/data/runtime/__fixture.ts",
      "src/data/store/__fixture.ts",
    ])
      expect(await purity(code, file), file).toHaveLength(1)
  })

  it("normalized relative paths within the allowed tiers pass", async () => {
    for (const [file, spec] of [
      ["src/data/__fixture.ts", "./x"],
      ["src/data/runtime/__fixture.ts", "../x"],
      ["src/server/__fixture.ts", "../model/x"],
      ["src/shell/__fixture.ts", "../ui/x"],
    ]) {
      expect(await restricted(importOf(spec), file), spec).toEqual([])
    }
  })

  // Блок чистоти T4 (`docs/architecture/client-data.md` «Шари»): ярусне правило й allow-list чистоти
  // разом; кожен блок несе повний перелік, бо опції flat config заміщуються.
  describe("T4 data zone", () => {
    const refusedBoth = async (spec: string, file: string) => [
      ...(await restricted(importOf(spec), file)),
      ...(await purity(importOf(spec), file)),
    ]
    const OUTSIDE = [
      "src/data/__fixture.ts",
      "src/data/nested/__fixture.ts",
      "src/data/__tests__/__fixture.ts",
      "src/data/runtime/__fixture.ts",
    ]
    const ALLOWED = ["simetra/model", "zod", "react", "./x"]

    it.each(OUTSIDE.flatMap((f) => ALLOWED.map((s) => [f, s])))(
      "%s allows %s",
      async (file, spec) => {
        expect(await refusedBoth(spec, file)).toEqual([])
      }
    )

    it.each([
      ["src/data/__fixture.ts", "simetra/server"],
      ["src/data/__fixture.ts", "simetra/compiler"],
      ["src/data/__fixture.ts", "simetra/schema"],
      ["src/data/__fixture.ts", "pg"],
      ["src/data/__fixture.ts", "../model"],
      ["src/data/__fixture.ts", "./../model"],
      ["src/data/nested/__fixture.ts", "../../model"],
      ["src/data/__fixture.ts", "@supabase/realtime-js"],
      ["src/data/store/__fixture.ts", "react"],
      ["src/data/store/__fixture.ts", "simetra/server"],
      ["src/data/store/__fixture.ts", "../../model"],
      ["src/data/runtime/__fixture.ts", "simetra/server"],
      ["src/data/runtime/__fixture.ts", "../../model"],
      ["src/data/runtime/__fixture.ts", "pg"],
      ["src/data/runtime/__fixture.ts", "@supabase/realtime-js"],
      // @tanstack/* не дозволено ніде в T4, зокрема в тестах і ядрі
      ...[
        "@tanstack/db",
        "@tanstack/react-db",
        "@tanstack/query-core",
        "@tanstack/query-db-collection",
      ].flatMap((spec) =>
        [
          "src/data/__fixture.ts",
          "src/data/nested/__fixture.ts",
          "src/data/__tests__/__fixture.ts",
          "src/data/runtime/__fixture.ts",
          "src/data/store/__fixture.ts",
        ].map((file) => [file, spec])
      ),
    ])("%s refuses %s", async (file, spec) => {
      expect(await refusedBoth(spec, file)).not.toEqual([])
    })

    it("src/data/store allows model, zod and ./x, but not react", async () => {
      const file = "src/data/store/__fixture.ts"
      for (const spec of ["simetra/model", "zod", "./x", "../x"])
        expect(await refusedBoth(spec, file), spec).toEqual([])
      expect(await purity(importOf("react"), file)).toHaveLength(1)
    })

    it("standard-columns rules still apply in src/data", async () => {
      const code = `export const r = (o: { standard: string }) => o.standard === "x"\n`
      expect(await ruleIds(code, "src/data/__fixture.ts")).toContain(
        "no-restricted-syntax"
      )
      expect(await ruleIds(code, "src/data/store/__fixture.ts")).toContain(
        "no-restricted-syntax"
      )
    })
  })

  // `TypeError` у виробничому T4. Тест іде на конфігу цілком, з
  // `identityConfigs` після зони: окреме `no-restricted-syntax` було б затерте.
  describe("T4 TypeError rule", () => {
    const typeErrorHits = async (code: string, file: string) => [
      ...(await byRule("no-restricted-globals", code, file)),
      ...(await byRule("no-restricted-properties", code, file)),
    ]
    const FORMS: Record<string, string> = {
      "new TypeError": `export const e = () => { throw new TypeError("x") }\n`,
      "TypeError call": `export const e = () => { throw TypeError("x") }\n`,
      alias: `const T = TypeError\nexport const e = () => { throw new T("x") }\n`,
      "globalThis.TypeError": `export const e = () => { throw new globalThis.TypeError("x") }\n`,
    }

    it.each(
      ["src/data/store/__fixture.ts", "src/data/runtime/__fixture.ts"].flatMap(
        (file) => Object.keys(FORMS).map((form) => [file, form] as const)
      )
    )("%s refuses %s", async (file, form) => {
      const hits = await typeErrorHits(FORMS[form]!, file)
      expect(hits).toHaveLength(1)
      expect(hits[0]).toContain("DataError")
    })

    it.each(Object.keys(FORMS))(
      "src/data/__tests__ allows %s",
      async (form) => {
        expect(
          await typeErrorHits(FORMS[form]!, "src/data/__tests__/__fixture.ts")
        ).toEqual([])
      }
    )

    it.each(Object.keys(FORMS))("outside src/data allows %s", async (form) => {
      expect(
        await typeErrorHits(FORMS[form]!, "src/model/__fixture.ts")
      ).toEqual([])
    })

    it("a DataError throw stays clean", async () => {
      const code = `import { DataError, what } from "../errors"\nexport const e = () => { throw new DataError("data.not-a-runtime", what\`x\`) }\n`
      expect(await typeErrorHits(code, "src/data/store/__fixture.ts")).toEqual(
        []
      )
    })
  })

  // `docs/architecture/client-data.md` «Шари»: `no-floating-promises` потребує типів, тож src/data
  // лінтується з projectService, а віртуальні фікстури — через
  // `allowDefaultProject` (закритий перелік в eslint.config.js).
  describe("T4 typed lint", () => {
    const floating = "async function f() {}\nf()\n"

    it.each([
      "src/data/__fixture.ts",
      "src/data/runtime/__fixture.ts",
      "src/data/store/__fixture.ts",
      "src/data/nested/__fixture.ts",
      "src/data/__tests__/__fixture.ts",
      "src/data/a/b/__fixture.ts",
    ])("%s reports a floating promise", async (file) => {
      expect(await ruleIds(floating, file)).toContain(
        "@typescript-eslint/no-floating-promises"
      )
    })

    it("typed parser keeps tier refusals", async () => {
      const code = `import "simetra/server"\n${floating}`
      const ids = await ruleIds(code, "src/data/__fixture.ts")
      expect(ids).toContain("no-restricted-imports")
      expect(ids).toContain("@typescript-eslint/no-floating-promises")
    })

    it("other tiers stay on the untyped parser", async () => {
      expect(await ruleIds(floating, "src/ui/__fixture.ts")).not.toContain(
        "@typescript-eslint/no-floating-promises"
      )
    })

    it("a fixture outside allowDefaultProject makes every helper throw", async () => {
      const file = "src/data/unlisted/__fixture.ts"
      const code = importOf("zod")
      await expect(restricted(code, file)).rejects.toThrow(/lint did not run/)
      await expect(purity(code, file)).rejects.toThrow(/lint did not run/)
      await expect(props(code, file)).rejects.toThrow(/lint did not run/)
      await expect(ruleIds(code, file)).rejects.toThrow(/lint did not run/)
    })

    it("a syntax error makes the helper throw", async () => {
      await expect(
        restricted("export const = 1\n", "src/model/__fixture.ts")
      ).rejects.toThrow(/lint did not run/)
    })
  })

  // `no-floating-promises` з `ignoreVoid: false` на `src/server`;
  // обіцянку в змінній і хук споживача лінт не бачить (гарантія — `#finish`).
  describe("T3 typed lint", () => {
    const FILE = "src/server/__fixture.ts"
    const RULE = "@typescript-eslint/no-floating-promises"
    it.each([
      ["a bare call", "async function f() {}\nf()\n"],
      ["a void call", "async function f() {}\nvoid f()\n"],
      [
        "void send(a).then(...)",
        "declare const send: (s: string) => Promise<number>\nvoid send('a').then(() => 1)\n",
      ],
    ])("%s is a floating promise", async (_name, code) => {
      expect(await ruleIds(code, FILE)).toContain(RULE)
    })

    it("an awaited call is clean", async () => {
      const code =
        "async function f() {}\nasync function g() {\n  await f()\n}\nexport { g }\n"
      expect(await ruleIds(code, FILE)).not.toContain(RULE)
    })

    it("a void call stays allowed outside src/server (src/data keeps the default ignoreVoid)", async () => {
      expect(
        await ruleIds(
          "async function f() {}\nvoid f()\n",
          "src/data/__fixture.ts"
        )
      ).not.toContain(RULE)
    })
  })

  it("ui does not import relative data", async () => {
    for (const spec of [
      "./../data/x",
      "../data",
      "../data/x",
      "../../data/x",
    ]) {
      const msgs = await purity(importOf(spec), "src/ui/__fixture.ts")
      expect(msgs, spec).toHaveLength(1)
    }
    expect(
      await purity(importOf("simetra/data"), "src/ui/__fixture.ts")
    ).toEqual([])
    expect(await purity(importOf("../x"), "src/ui/__fixture.ts")).toEqual([])
  })

  it("a primitive does not import a host, and keeps the bans of T5", async () => {
    const file = "src/ui/primitives/__fixture.ts"
    for (const spec of [
      "../list/state-cell",
      "../card/card-host",
      "./../list",
      "../../ui/card/x",
    ]) {
      const msgs = await purity(importOf(spec), file)
      expect(msgs, spec).toHaveLength(1)
      expect(msgs[0], spec).toContain("t5.primitive-host")
    }
    for (const [spec, code] of [
      ["zod", "t5.external-import"],
      ["../../data/x", "t5.relative-data"],
      ["../model/x", "t5.relative-model"],
    ] as const)
      expect((await purity(importOf(spec), file)).join(), spec).toContain(code)
    for (const spec of ["../refusal", "./button", "simetra/ui/model"])
      expect(await purity(importOf(spec), file), spec).toEqual([])
    // Хост примітиви бере, і хост хостові не заборонено.
    expect(
      await purity(importOf("../list/state-cell"), "src/ui/card/__fixture.ts")
    ).toEqual([])
  })

  // Перелік тест тримає сам, як і таблицю ярусів: рядок, що випав із конфігу
  // чи тихо додався, інакше пройшов би разом із тестом.
  describe("T5 import list", () => {
    const file = "src/ui/__fixture.ts"

    it.each([
      "react",
      "@tanstack/react-virtual",
      "@base-ui/react/alert-dialog",
      "@base-ui/react/autocomplete",
      "@base-ui/react/button",
      "@base-ui/react/combobox",
      "@base-ui/react/dialog",
      "@base-ui/react/menu",
      "@base-ui/react/popover",
      "@base-ui/react/select",
      "@base-ui/react/tabs",
      "@headless-tree/core",
      "@headless-tree/react",
      "lucide-react",
      "simetra/model",
      "simetra/data",
      "simetra/data/react",
      "simetra/ui/model",
      "./x",
      "../x",
    ])("allows %s", async (spec) => {
      expect(await purity(importOf(spec), file)).toEqual([])
      expect(await restricted(importOf(spec), file)).toEqual([])
    })

    it.each(T5_REFUSED)(
      "refuses %s with one message that carries the fix",
      async (spec) => {
        const msgs = await purity(importOf(spec), file)
        expect(msgs).toHaveLength(1)
        for (const part of [`'${spec}'`, "t5.external-import", "§9"])
          expect(msgs[0]).toContain(part)
      }
    )

    // Календар застосунок дає сам: інакше його бібліотека стала б потрібна
    // кожному.
    it.each([
      ["src/ui/__fixture.ts", "./calendar"],
      ["src/ui/fields/__fixture.ts", "../calendar"],
      ["src/ui/fields/__fixture.ts", "../calendar/index"],
      ["src/ui/primitives/__fixture.ts", "../calendar"],
    ])("%s refuses %s", async (from, spec) => {
      const msgs = await purity(importOf(spec), from)
      expect(msgs).toHaveLength(1)
      expect(msgs[0]).toContain("t5.relative-calendar")
    })

    it("the calendar entry takes its library, React and the types of simetra/ui alone", async () => {
      const inside = "src/ui/calendar/__fixture.ts"
      for (const spec of [
        "react",
        "react-aria-components",
        "@internationalized/date",
        "simetra/ui",
        "./x",
      ])
        expect(await purity(importOf(spec), inside), spec).toEqual([])
      for (const spec of [
        "../fields",
        "lucide-react",
        "simetra/data",
        "./../x",
      ]) {
        const msgs = await purity(importOf(spec), inside)
        expect(msgs, spec).toHaveLength(1)
        expect(msgs[0]).toContain("t5.calendar-import")
      }
    })

    // `./mcp` не веде в інший ярус, а перелік пропускає відносні шляхи: тут
    // відмовляє лише власний рядок блоку T5.
    it("keeps the relative mcp ban", async () => {
      const msgs = await purity(importOf("./mcp"), file)
      expect(msgs).toHaveLength(1)
      expect(msgs[0]).toContain("MCP zone")
    })

    it("judges type imports, and only production files", async () => {
      expect(
        await purity(
          `import type { X } from "clsx"\nexport type Y = X\n`,
          "src/ui/list/__fixture.tsx"
        )
      ).toHaveLength(1)
      expect(
        await purity(importOf("vitest"), "src/ui/__tests__/__fixture.ts")
      ).toEqual([])
    })
  })

  // Версій рядків T5 не порівнює: пару судить ядро (Р-1176-6).
  describe("T5 row versions", () => {
    const versions = async (code: string, file: string) =>
      (await byRule("no-restricted-syntax", code, file)).filter((m) =>
        m.includes("t5.row-version")
      )
    const compare = (expression: string) =>
      `export const f = (a: any, b: any, version: number) => ${expression}\n`

    it.each([
      "a.version > b",
      "b < a.version",
      "a.version >= b.version",
      "a?.version !== b",
      "b === a?.version",
      "a.version! <= b",
      "a?.version! == b",
      'a["version"] != b',
      "version > b",
      "(a.version ?? 0) > b",
      "b >= (a?.version ?? 0)",
      "(version ?? 0) > b",
      "Number(a.version) > b",
      "a.row!.version - b > 0",
      "Math.max(a.version!, b) === b",
      'Number(a["version"]) > b',
      // Свідома ціна: функція всередині сторони теж рахується.
      "a.some((r: any) => r.version) === b",
    ])("refuses %s", async (expression) => {
      for (const file of [
        "src/ui/__fixture.ts",
        "src/ui/card/__fixture.tsx",
        "src/ui/model/__fixture.ts",
        // Модуль чернетки винятку не має.
        "src/ui/model/draft.ts",
        "src/ui/model/draft-view.ts",
      ]) {
        const msgs = await versions(compare(expression), file)
        expect(msgs, file).toHaveLength(1)
        for (const part of [
          "Rule: ",
          "Fix: ",
          "storeAhead",
          "rowNewerThanBase",
        ])
          expect(msgs[0]).toContain(part)
      }
      expect(
        await versions(compare(expression), "src/ui/__tests__/__fixture.ts")
      ).toEqual([])
    })

    it.each([
      "a.version",
      "a.version === undefined",
      "a?.version != null",
      "a.version + b",
      "a.revision > b.revision",
      // Версія поруч із порівнянням, а не в його стороні
      "a.stale === b ? a.version : 0",
      "a.version !== undefined && a.revision > b",
      "a.send({ version: 1 }) === b",
      "rowNewerThanBase(a, b) === true",
    ])("allows %s", async (expression) => {
      expect(
        await versions(compare(expression), "src/ui/__fixture.ts")
      ).toEqual([])
    })
  })

  describe("T5 local dates", () => {
    const local = async (code: string, file: string) =>
      (await byRule("no-restricted-syntax", code, file)).filter((m) =>
        m.includes("t5.local-date")
      )
    const read = (expression: string) =>
      `export const f = (at: any) => ${expression}\n`

    it.each([
      "at.getHours()",
      "at.getFullYear()",
      "at.getMonth()",
      "at.getDate()",
      "at.getDay()",
      "at.getMilliseconds()",
      "at.getTimezoneOffset()",
      "at.setHours(0, 0)",
      "at.toLocaleString()",
      "at.toLocaleDateString('uk')",
      "at.toLocaleTimeString()",
      "at.toDateString()",
      "at.toTimeString()",
      "at?.getMinutes()",
      'at["getSeconds"]()',
      "(({ getHours }) => getHours)(at)",
    ])("refuses %s", async (expression) => {
      for (const file of [
        "src/ui/__fixture.ts",
        "src/ui/fields/__fixture.tsx",
        "src/ui/model/__fixture.ts",
      ]) {
        const msgs = await local(read(expression), file)
        expect(msgs, file).toHaveLength(1)
        for (const part of ["Rule: ", "Fix: ", "momentToZonedTime"])
          expect(msgs[0]).toContain(part)
      }
      expect(
        await local(read(expression), "src/ui/__tests__/__fixture.ts")
      ).toEqual([])
    })

    it.each([
      "at.getUTCHours()",
      "at.getTime()",
      "at.toISOString()",
      "Date.now() - at",
      "at.getDataset()",
      "({ getHours: at })",
    ])("allows %s", async (expression) => {
      expect(await local(read(expression), "src/ui/__fixture.ts")).toEqual([])
    })
  })

  // Вхід `simetra/ui/model` — модулі форми без React: хости беруть його лише
  // пакетним шляхом, а з T4 він не дістає записувача.
  describe("T5 model zone", () => {
    const inside = "src/ui/model/__fixture.ts"
    const nested = "src/ui/model/a/__fixture.ts"

    it("allows ./x, simetra/model and other names of simetra/data", async () => {
      for (const spec of ["./x", "./a/b", "simetra/model"])
        expect(await purity(importOf(spec), inside), spec).toEqual([])
      for (const code of [
        `import { matchState } from "simetra/data"\nexport const used = matchState\n`,
        `import type { MutationStatus } from "simetra/data"\nexport type Y = MutationStatus\n`,
      ]) {
        expect(await purity(code, inside), code).toEqual([])
        expect(await restricted(code, inside), code).toEqual([])
      }
    })

    it.each([
      "react",
      "simetra/data/react",
      "@tanstack/react-virtual",
      "@base-ui/react/alert-dialog",
      "@base-ui/react/autocomplete",
      "@base-ui/react/button",
      "@base-ui/react/combobox",
      "@base-ui/react/dialog",
      "@base-ui/react/menu",
      "@base-ui/react/popover",
      "@base-ui/react/select",
      "@base-ui/react/tabs",
      "@headless-tree/core",
      "@headless-tree/react",
      "lucide-react",
    ])("refuses %s with the model message", async (spec) => {
      for (const file of [inside, nested]) {
        const msgs = await purity(importOf(spec), file)
        expect(msgs, file).toHaveLength(1)
        expect(msgs[0]).toContain("t5.model-import")
        expect(msgs[0]).toContain(`'${spec}'`)
      }
    })

    // Зона моделі не повторює заборон решти T5 (пізніший блок flat config
    // замінює опції правила), тож кожну мусить покривати її власний перелік.
    // Відносні шляхи йдуть за теку моделі: `./model` чи `./mcp` — її файли.
    it.each([
      ...T5_REFUSED,
      "../data",
      "../../data/x",
      "../model",
      "../../model",
      "./../model/x",
      "../../ui/model",
      "../mcp",
      "../../shell/mcp",
    ])("refuses %s, as T5 does, with one own message", async (spec) => {
      expect(
        await purity(importOf(spec), "src/ui/card/__fixture.ts")
      ).toHaveLength(1)
      for (const file of [inside, nested]) {
        const msgs = await purity(importOf(spec), file)
        expect(msgs, file).toHaveLength(1)
        expect(msgs[0]).toContain("t5.model-import")
      }
    })

    // Решті T5 це дозволено, моделі — ні: вихід відносним шляхом дав би другу
    // копію модуля в `dist/ui/model`.
    it.each(["../messages", "./../card/x", "./a/../../x", "simetra/ui/model"])(
      "refuses %s, which the rest of T5 may import",
      async (spec) => {
        const msgs = await purity(importOf(spec), inside)
        expect(msgs).toHaveLength(1)
        expect(msgs[0]).toContain("t5.model-import")
      }
    )

    it.each([
      ["writerOf", `import { writerOf } from "simetra/data"\nwriterOf()\n`],
      [
        "createDataRuntime",
        `import { createDataRuntime } from "simetra/data"\ncreateDataRuntime()\n`,
      ],
      [
        "a DataWriter type",
        `import type { DataWriter } from "simetra/data"\nexport type Y = DataWriter\n`,
      ],
      [
        "a namespace",
        `import * as data from "simetra/data"\nexport const used = data\n`,
      ],
      ["a re-export of all", `export * from "simetra/data"\n`],
      ["a named re-export", `export { writerOf } from "simetra/data"\n`],
    ])("refuses the writer through %s", async (_name, code) => {
      const msgs = await purity(code, inside)
      expect(msgs.length).toBeGreaterThan(0)
      for (const m of msgs) expect(m).toContain("t5.model-writer")
    })

    it.each([
      ["src/ui/__fixture.ts", "./model"],
      ["src/ui/__fixture.ts", "./model/x"],
      ["src/ui/card/__fixture.ts", "../model"],
      ["src/ui/card/__fixture.ts", "../model/x"],
      ["src/ui/card/__fixture.ts", "./../model"],
      ["src/ui/card/__fixture.ts", "../../ui/model"],
      ["src/ui/card/__fixture.ts", "../../../src/ui/model/x"],
    ])("%s: relative %s into the model is refused", async (file, spec) => {
      const msgs = await purity(importOf(spec), file)
      expect(msgs).toHaveLength(1)
      expect(msgs[0]).toContain("t5.relative-model")
    })

    it("tests of the model import what the other T5 tests do", async () => {
      for (const spec of ["vitest", "react", "../model", "../../x"])
        expect(
          await purity(importOf(spec), "src/ui/model/__tests__/__fixture.ts"),
          spec
        ).toEqual([])
    })
  })

  // `docs/architecture/realtime.md` «Порт каналу (T0)»: SDK `centrifuge` —
  // необов'язковий peer, тож його імпортує лише `src/data/centrifugo`; решта T4
  // лишається без нього.
  describe("T4 centrifugo zone", () => {
    const inside = "src/data/centrifugo/__fixture.ts"
    const both = async (spec: string, file: string) => [
      ...(await restricted(importOf(spec), file)),
      ...(await purity(importOf(spec), file)),
    ]

    it("allows centrifuge, model, zod, react and ./x only in the folder", async () => {
      for (const spec of ["centrifuge", "simetra/model", "zod", "react", "./x"])
        expect(await both(spec, inside), spec).toEqual([])
    })

    it.each([
      "src/data/store/__fixture.ts",
      "src/data/runtime/__fixture.ts",
      "src/data/__fixture.ts",
      "src/ui/__fixture.ts",
    ])("%s refuses centrifuge", async (file) => {
      expect(await both("centrifuge", file)).not.toEqual([])
    })

    it.each([
      ["src/data/__fixture.ts", "./centrifugo"],
      ["src/data/__fixture.ts", "./centrifugo/x"],
      ["src/data/runtime/__fixture.ts", "../centrifugo"],
      ["src/data/runtime/__fixture.ts", "../centrifugo/x"],
      ["src/data/store/__fixture.ts", "../centrifugo/x"],
      ["src/data/runtime/__fixture.ts", "../../data/centrifugo/x"],
      ["src/data/__fixture.ts", "../../src/data/centrifugo/x"],
    ])("%s: centrifugo detour %s is refused", async (file, spec) => {
      expect(await purity(importOf(spec), file), spec).toHaveLength(1)
    })

    it("ui does not import simetra/data/centrifugo", async () => {
      expect(
        await purity(importOf("simetra/data/centrifugo"), "src/ui/__fixture.ts")
      ).toHaveLength(1)
    })

    it.each([
      "simetra/server",
      "simetra/compiler",
      "pg",
      "../../model",
      "@tanstack/db",
      "@supabase/realtime-js",
    ])("the folder still refuses %s", async (spec) => {
      expect(await both(spec, inside)).not.toEqual([])
    })
  })

  // Спека П4-F §5.4: SDK MCP — необов'язковий peer, тож його імпортує лише
  // `src/shell/mcp`; решта пакета, зокрема `simetra/shell`, працює без нього.
  describe("T6 mcp zone", () => {
    const inside = "src/shell/mcp/__fixture.ts"
    const both = async (spec: string, file: string) => [
      ...(await restricted(importOf(spec), file)),
      ...(await purity(importOf(spec), file)),
    ]

    it("allows the SDK, lower tiers and ./x in the folder", async () => {
      for (const spec of [
        "@modelcontextprotocol/server",
        "simetra/server",
        "simetra/model",
        "./x",
      ])
        expect(await both(spec, inside), spec).toEqual([])
      expect(
        await both(
          "@modelcontextprotocol/server",
          "src/shell/mcp/a/__fixture.ts"
        )
      ).toEqual([])
    })

    it.each(
      [
        ...TIERS.map((tier) => `src/${tier}/__fixture.ts`),
        "src/shell/a/__fixture.ts",
      ].flatMap((file) => [
        [file, "@modelcontextprotocol/server"],
        [file, "@modelcontextprotocol/server/stdio"],
      ])
    )("%s refuses %s", async (file, spec) => {
      expect(await purity(importOf(spec), file)).toHaveLength(1)
    })

    it.each([
      ["src/shell/__fixture.ts", "./mcp"],
      ["src/shell/__fixture.ts", "./mcp/entry"],
      ["src/shell/a/__fixture.ts", "../mcp"],
      ["src/ui/__fixture.ts", "../shell/mcp"],
      ["src/schema/__fixture.ts", "../../src/shell/mcp/x"],
    ])("%s: mcp detour %s is refused", async (file, spec) => {
      expect(await both(spec, file), spec).not.toEqual([])
    })

    it.each(["pg", "better-auth", "@supabase/pg-delta"])(
      "the folder still refuses %s",
      async (spec) => {
        expect(await purity(importOf(spec), inside)).toHaveLength(1)
      }
    )
  })

  describe("T6 agent-oauth zone", () => {
    const inside = "src/shell/agent-oauth/__fixture.ts"
    const LIBRARIES = [
      "oidc-provider",
      "oidc-provider/lib/helpers/x",
      "srvx",
      "srvx/node",
    ]

    it("allows its libraries, lower tiers and ./x in the folder", async () => {
      for (const spec of [
        ...LIBRARIES,
        "simetra/server",
        "simetra/model",
        "./x",
      ]) {
        expect(await restricted(importOf(spec), inside), spec).toEqual([])
        expect(await purity(importOf(spec), inside), spec).toEqual([])
      }
      expect(
        await purity(
          importOf("oidc-provider"),
          "src/shell/agent-oauth/a/__fixture.ts"
        )
      ).toEqual([])
    })

    it.each(
      [
        ...TIERS.map((tier) => `src/${tier}/__fixture.ts`),
        "src/shell/a/__fixture.ts",
        "src/shell/mcp/__fixture.ts",
      ].flatMap((file) => LIBRARIES.map((spec) => [file, spec]))
    )("%s refuses %s", async (file, spec) => {
      expect(await purity(importOf(spec), file)).toHaveLength(1)
    })

    it.each(LIBRARIES)("a type import of %s is refused too", async (spec) => {
      const code = `import type { Probe } from "${spec}"\nexport type Used = Probe\n`
      expect(await purity(code, "src/shell/__fixture.ts")).toHaveLength(1)
    })

    // Лише `purity`: ярусна зона відмовила б міжярусний обхід і без цієї
    // заборони, тож вона мусить тримати його сама
    it.each([
      ["src/shell/__fixture.ts", "./agent-oauth"],
      ["src/shell/__fixture.ts", "./agent-oauth/provider"],
      ["src/shell/a/__fixture.ts", "../agent-oauth"],
      ["src/shell/mcp/__fixture.ts", "../agent-oauth"],
      ["src/schema/__fixture.ts", "../../src/shell/agent-oauth/x"],
      ["src/compiler/__fixture.ts", "../shell/agent-oauth"],
      ["src/ui/__fixture.ts", "../shell/agent-oauth"],
      ["src/ui/primitives/__fixture.ts", "../../shell/agent-oauth"],
    ])("%s: agent-oauth detour %s is refused", async (file, spec) => {
      const msgs = await purity(importOf(spec), file)
      expect(msgs, spec).toHaveLength(1)
      expect(msgs[0]).toContain("t6.agent-oauth-zone")
    })

    // Production визначає лише host (Р-1358-6)
    const NODE_ENV_READS: Record<string, string> = {
      "process.env.NODE_ENV": "export const e = process.env.NODE_ENV\n",
      'process.env["NODE_ENV"]': 'export const e = process.env["NODE_ENV"]\n',
      "env.NODE_ENV":
        "export const e = (env: Record<string, string>) => env.NODE_ENV\n",
      "destructured process.env":
        "const { NODE_ENV } = process.env\nexport const e = NODE_ENV\n",
      "destructured parameter":
        "export const e = ({ NODE_ENV }: Record<string, string>) => NODE_ENV\n",
      "nested destructuring":
        "const {\n  env: { NODE_ENV: mode },\n} = process\nexport const e = mode\n",
    }

    it.each(Object.keys(NODE_ENV_READS))(
      "the folder refuses to read %s",
      async (form) => {
        for (const file of [inside, "src/shell/agent-oauth/a/__fixture.ts"]) {
          const msgs = await props(NODE_ENV_READS[form]!, file)
          expect(msgs, file).toHaveLength(1)
          expect(msgs[0]).toContain("t6.agent-oauth-production-by-host")
        }
      }
    )

    it("tests of the folder and the rest of the shell read NODE_ENV", async () => {
      for (const file of [
        "src/shell/agent-oauth/__tests__/__fixture.ts",
        "src/shell/__fixture.ts",
      ])
        for (const code of Object.values(NODE_ENV_READS))
          expect(await props(code, file), file).toEqual([])
    })

    it.each([
      "@modelcontextprotocol/server",
      "../mcp",
      "pg",
      "better-auth",
      "@supabase/pg-delta",
    ])("the folder still refuses %s", async (spec) => {
      expect(await purity(importOf(spec), inside)).toHaveLength(1)
    })
  })

  it("mts and cts are covered", async () => {
    for (const ext of ["mts", "cts"]) {
      const msgs = await restricted(
        importOf("simetra/compiler"),
        `src/model/__fixture.${ext}`
      )
      expect(msgs, ext).toHaveLength(1)
    }
  })
})

// Межа фреймворку пакета `create-simetra-app`: зона з `eslint.tier-zones.js`
// підключена його власним конфігом, тож і лінт іде з теки того пакета.
describe("no-console zone", () => {
  const code = 'console.warn("x")\nexport const x = 1\n'
  const consoleRule = (file: string) => byRule("no-console", code, file)

  it("refuses console in production sources of every checked folder", async () => {
    // Сусіди винятків — у тих самих теках (Р-Ж4-11)
    for (const file of [
      "src/server/__fixture.ts",
      "src/data/runtime/__fixture.ts",
      "src/ui/__fixture.ts",
      "src/shell/__fixture.ts",
    ])
      expect(await consoleRule(file), file).toHaveLength(1)
  })

  it("allows console in default-sink.ts, data/runtime/runtime.ts and __tests__", async () => {
    for (const file of [
      "src/server/default-sink.ts",
      "src/data/runtime/runtime.ts",
      "src/server/__tests__/x.ts",
      "src/ui/__tests__/x.ts",
    ])
      expect(await consoleRule(file), file).toEqual([])
  })
})

describe("create-simetra-app framework boundary", () => {
  const APP = join(PKG, "..", "create-simetra-app")
  const appEslint = new ESLint({ cwd: APP })
  const START = [
    "@tanstack/react-start",
    "@tanstack/react-start/server",
    "@tanstack/start-plugin-core",
  ]

  async function lintApp(code: string, file: string) {
    const [result] = await appEslint.lintText(code, {
      filePath: join(APP, file),
      warnIgnored: true,
    })
    const messages = result?.messages ?? []
    // Ігнорований файл дав би порожній результат і мовчки зелений кейс
    expect(result, `${file}: file ignored by eslint`).toBeDefined()
    const broken = messages.filter((m) => m.fatal || m.ruleId === null)
    if (broken.length > 0)
      throw new Error(
        `${file}: lint did not run: ${broken.map((m) => m.message).join("; ")}`
      )
    return messages
      .filter((m) => m.ruleId === "no-restricted-imports")
      .map((m) => m.message)
  }

  it("rejects TanStack Start in the package sources", async () => {
    for (const spec of START) {
      const msgs = await lintApp(importOf(spec), "src/__fixture.ts")
      expect(msgs, spec).toHaveLength(1)
      expect(msgs[0]).toContain("Framework boundary")
    }
  })

  it("allows TanStack Start in the template and in e2e", async () => {
    for (const file of ["template/src/__fixture.ts", "e2e/__fixture.ts"])
      for (const spec of START)
        expect(await lintApp(importOf(spec), file), `${file}: ${spec}`).toEqual(
          []
        )
  })
})
