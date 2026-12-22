// Пакет правил `simetra/eslint` (спека моделі інтерфейсу §5.12). Імпорт за
// власним ім'ям пакета доводить і dev-`exports`.
import { ESLint, type Linter } from "eslint"
import { simetraInterface, simetraPlugin } from "simetra/eslint"
import tseslint from "typescript-eslint"
import { beforeAll, describe, expect, it } from "vitest"

const PARSER: Linter.Config = {
  files: ["**/*.{ts,tsx,js}"],
  languageOptions: {
    parser: tseslint.parser as Linter.Parser,
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
}
const linter = (...config: Linter.Config[]) =>
  new ESLint({
    overrideConfigFile: true,
    overrideConfig: [PARSER, ...config],
  })

const SCOPE = { files: ["src/ui/**"], ignores: ["**/__tests__/**"] }
const whole = linter(...simetraInterface({ ...SCOPE, list: "src/ui/list/**" }))
const UI = "src/ui/__fixture.tsx"
const LIST = "src/ui/list/__fixture.tsx"

// Фатальна помилка парсингу не має мовчки давати «нуль порушень»
async function refusals(code: string, file = UI, eslint = whole) {
  const [result] = await eslint.lintText(code, {
    filePath: file,
    warnIgnored: true,
  })
  const messages = result?.messages ?? []
  const broken = messages.filter((m) => m.fatal || m.ruleId === null)
  if (broken.length > 0 || !result)
    throw new Error(
      `lint did not run: ${broken.map((m) => m.message).join("; ")}`
    )
  for (const m of messages) {
    // Стабільний код і виправлення — у кожному повідомленні
    expect(m.message).toContain(`(${m.ruleId}).`)
    expect(m.message).toContain("Fix: ")
  }
  return messages.map((m) => m.ruleId!)
}

beforeAll(async () => {
  await refusals("")
}, 60_000)

type Case = { refused: string[]; allowed: string[] }
const CASES: Record<string, Case> = {
  "no-direct-network": {
    refused: [
      'export const a = () => fetch("/x")',
      "export const a = new XMLHttpRequest()",
      'export const a = new WebSocket("wss://x")',
      'export const a = new EventSource("/x")',
      'export const a = () => globalThis.fetch("/x")',
      'export const a = new window.WebSocket("wss://x")',
      'export const a = () => self["fetch"]("/x")',
      'export const a = () => window.self.fetch("/x")',
      'export const a = () => window?.fetch("/x")',
      "export const a = { fetch }",
      // Локальна `fetch` в іншій функції не звільняє глобальну
      "export const a = (fetch: () => void) => fetch()\nexport const b = () => fetch('/x')",
    ],
    allowed: [
      'export const a = (options: { fetch: (u: string) => void }) => options.fetch("/x")',
      'export const a = (fetch: (u: string) => void) => fetch("/x")',
      'export const a = () => {\n  const fetch = (u: string) => u\n  return fetch("/x")\n}',
      'import { fetch } from "./x"\nexport const a = () => fetch()',
      "export const a = { fetch: 1, WebSocket: 2 }",
      "export type F = typeof fetch",
      "export type F = typeof globalThis.fetch",
      "export type F = { socket: WebSocket }",
      "export const a = (window: { fetch: () => void }) => window.fetch()",
      "export const a = window.location",
    ],
  },
  "no-use-optimistic": {
    refused: [
      'import { useOptimistic } from "react"\nexport const a = useOptimistic',
      'import { useOptimistic as u } from "react"\nexport const a = u',
      'export { useOptimistic } from "react"',
      'import * as React from "react"\nexport const a = React.useOptimistic',
      'import React from "react"\nexport const a = React["useOptimistic"]',
      'import * as React from "react"\nexport const { useOptimistic } = React',
      'export * from "react"',
      'export * as R from "react"',
    ],
    allowed: [
      'import { useState } from "react"\nexport const a = useState',
      'import * as React from "react"\nexport const a = React.useState',
      'import { useOptimistic } from "./x"\nexport const a = useOptimistic',
      'export * from "./x"',
      "export const a = ({ useOptimistic }: { useOptimistic: boolean }) => useOptimistic",
      "export const a = (props: { useOptimistic: boolean }) => {\n  const { useOptimistic } = props\n  return useOptimistic\n}",
    ],
  },
  "no-suppress-hydration-warning": {
    refused: [
      "export const a = <time suppressHydrationWarning />",
      'export const a = createElement("time", { suppressHydrationWarning: true })',
      'export const a = React.createElement("time", { "suppressHydrationWarning": true })',
    ],
    allowed: [
      'export const a = <time dateTime="2026" />',
      "export const a = { suppressHydrationWarning: true }",
    ],
  },
  "no-math-random": {
    refused: [
      "export const a = Math.random()",
      'export const a = Math["random"]',
      "export const { random } = Math",
      "let r\n;({ random: r } = Math)",
      "export const a = ({ random } = Math) => random()",
    ],
    allowed: [
      "export const a = Math.max(1, 2)",
      "export const { max } = Math",
      "export const a = (g: { random: () => number }) => g.random()",
    ],
  },
  "scroll-only-in-list": {
    refused: [
      'import { useVirtualizer } from "@tanstack/react-virtual"\nexport const a = useVirtualizer',
      'import type { Virtualizer } from "@tanstack/react-virtual"\nexport type V = Virtualizer<Element, Element>',
      'export * from "@tanstack/react-virtual"',
      'export const a = () => import("@tanstack/react-virtual")',
      "export const a = <div onScroll={() => 1} />",
      'export const a = createElement("div", { onScroll: () => 1 })',
      'export const a = (el: Element) => el.addEventListener("scroll", () => 1)',
    ],
    allowed: [
      'import { x } from "@tanstack/react-router"\nexport const a = x',
      "export const a = <div onClick={() => 1} />",
      'export const a = (el: Element) => el.addEventListener("click", () => 1)',
    ],
  },
  "no-db-driver": {
    refused: [
      'import pg from "pg"\nexport const a = pg',
      'import "pg"',
      'import p from "pg/lib/pool"\nexport const a = p',
      'import p from "pg-pool"\nexport const a = p',
      'import p from "postgres"\nexport const a = p',
      'import { neon } from "@neondatabase/serverless"\nexport const a = neon',
      'import { sql } from "@vercel/postgres"\nexport const a = sql',
      'import { PGlite } from "@electric-sql/pglite"\nexport const a = PGlite',
      'import s from "slonik"\nexport const a = s',
      'import { Pool, type PoolClient } from "pg"\nexport const a = Pool',
      'export { Pool } from "pg"',
      'export * from "pg"',
      'export const a = () => import("pg")',
      'import pg = require("pg")\nexport const a = pg',
    ],
    allowed: [
      'import type { Pool } from "pg"\nexport type P = Pool',
      'import { type Pool } from "pg"\nexport type P = Pool',
      'export type { Pool } from "pg"',
      'export { type Pool } from "pg"',
      'import type pg = require("pg")\nexport type P = pg.Pool',
      'export type P = import("pg").Pool',
      'import x from "pgvector"\nexport const a = x',
    ],
  },
  "no-server-entry": {
    refused: [
      'import { createCommandRuntime } from "simetra/server"\nexport const a = createCommandRuntime',
      'import type { X } from "simetra/server"\nexport type Y = X',
      'export * from "simetra/server/signals"',
      'export const a = () => import("simetra/server")',
    ],
    allowed: [
      'import { x } from "simetra/data"\nexport const a = x',
      'import { x } from "simetra/serverless"\nexport const a = x',
    ],
  },
  "no-testing-entry": {
    refused: [
      'import { x } from "simetra/data/testing"\nexport const a = x',
      'export * from "simetra/shell/testing/x"',
      'export const a = () => import("simetra/server-x/testing")',
    ],
    allowed: [
      'import { x } from "simetra/data"\nexport const a = x',
      'import { x } from "./testing"\nexport const a = x',
      'import { x } from "other/data/testing"\nexport const a = x',
    ],
  },
}

describe("simetra/eslint rules", () => {
  it("has a case for every rule of the plugin", () => {
    expect(Object.keys(CASES).sort()).toEqual(
      Object.keys(simetraPlugin.rules).sort()
    )
  })

  describe.each(Object.entries(CASES))("simetra/%s", (id, c) => {
    it.each(c.refused)("refuses %s", async (code) => {
      expect(await refusals(code)).toContain(`simetra/${id}`)
    })

    it.each(c.allowed)("allows %s", async (code) => {
      expect(await refusals(code)).toEqual([])
    })
  })

  it("refuses a global declared by languageOptions.globals", async () => {
    const declared = linter(...simetraInterface(SCOPE), {
      languageOptions: { globals: { fetch: "readonly", window: "readonly" } },
    })
    expect(
      await refusals("export const a = fetch\nwindow.fetch()", UI, declared)
    ).toEqual(["simetra/no-direct-network", "simetra/no-direct-network"])
  })
})

describe("simetra/scroll-only-in-list messages", () => {
  it("names the component to render and states the rule", () => {
    const messages = Object.values(
      simetraPlugin.rules["scroll-only-in-list"]!.meta!.messages!
    )
    expect(messages).toHaveLength(3)
    for (const message of messages) {
      expect(message).toContain('VirtualList or ListHost from "simetra/ui"')
      expect(message).toMatch(/\. Only the list component [^.]+[.,]/u)
    }
  })
})

describe("simetraInterface", () => {
  const SCROLL = "export const a = <div onScroll={() => 1} />"

  it("lifts only scroll-only-in-list in the list folder", async () => {
    expect(await refusals(SCROLL, LIST)).toEqual([])
    expect(
      await refusals(
        'import { useVirtualizer } from "@tanstack/react-virtual"\nexport const a = useVirtualizer',
        LIST
      )
    ).toEqual([])
    expect(await refusals("export const a = Math.random()", LIST)).toEqual([
      "simetra/no-math-random",
    ])
  })

  it("refuses scrolling everywhere without `list`", async () => {
    const noList = linter(...simetraInterface(SCOPE))
    expect(await refusals(SCROLL, LIST, noList)).toEqual([
      "simetra/scroll-only-in-list",
    ])
  })

  it("judges neither ignored files nor files outside `files`", async () => {
    // `__tests__` теки списку бачить лише блок `list`: плагіна там немає
    for (const file of [
      "src/ui/__tests__/x.tsx",
      "src/ui/list/__tests__/x.tsx",
      "src/server/x.tsx",
    ])
      expect(await refusals("export const a = Math.random()", file)).toEqual([])
  })

  it("takes `files` alone", async () => {
    const bare = linter(...simetraInterface({ files: ["src/ui/**"] }))
    expect(await refusals("export const a = Math.random()", UI, bare)).toEqual([
      "simetra/no-math-random",
    ])
  })

  it("lets the plugin enable one rule next to the whole set", async () => {
    const mixed = linter(...simetraInterface(SCOPE), {
      files: ["src/server/**"],
      plugins: { simetra: simetraPlugin },
      rules: { "simetra/no-db-driver": "error" },
    })
    const code = 'import pg from "pg"\nexport const a = [pg, Math.random()]'
    expect(await refusals(code, "src/server/x.ts", mixed)).toEqual([
      "simetra/no-db-driver",
    ])
  })
})
