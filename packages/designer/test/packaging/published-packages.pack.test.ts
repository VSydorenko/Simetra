import {
  appendFile,
  cp,
  readdir,
  readFile,
  readlink,
  writeFile,
} from "node:fs/promises"
import { dirname, join, resolve, sep } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { publint } from "publint"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  exec,
  installConsumer,
  REPO,
  listPackedFiles,
  packageRoots,
  packWorkspace,
  readPackedManifest,
  removeTemps,
  repackWithVersion,
} from "./support"

// Гейт пакування: потребує свіжого `pnpm build:packages` (корінь репо).
let tarballs: { simetra: string; designer: string }

beforeAll(async () => {
  tarballs = await packWorkspace()
})

afterAll(removeTemps)

const SKILL_DIRS = [".agents/skills", ".claude/skills"]
const AGENTS = "claude,codex,cursor,vscode"
const CONFIGS = [
  ".mcp.json",
  ".codex/config.toml",
  ".cursor/mcp.json",
  ".vscode/mcp.json",
]

/** Ціль лінку скіла, яку `init` мусить записати (спека designer §4.2). */
const skillTarget = (name: string) =>
  `../../node_modules/@simetrajs/designer/skills/${name}`

async function packedSkills(tarball: string): Promise<string[]> {
  return (await listPackedFiles(tarball))
    .map((f) => /^skills\/([^/]+)\/SKILL\.md$/.exec(f)?.[1])
    .filter((n): n is string => n !== undefined)
    .sort()
}

/**
 * Запускає MCP-сервер так, як його запустить агент: `command`/`args` із
 * `.mcp.json`, робоча тека — корінь проєкту.
 */
async function configuredServerTools(consumer: string): Promise<string[]> {
  const config = JSON.parse(
    await readFile(join(consumer, ".mcp.json"), "utf8")
  ) as { mcpServers: { simetra: { command: string; args: string[] } } }
  const { command, args } = config.mcpServers.simetra
  const client = new Client({ name: "packaging-gate", version: "0" })
  await client.connect(
    new StdioClientTransport({ command, args, cwd: consumer })
  )
  try {
    const { tools } = await client.listTools()
    return tools.map((t) => t.name)
  } finally {
    await client.close()
  }
}

/** publint над tarball: повідомлення рівня warning і вище. */
async function publintMessages(tarball: string): Promise<string[]> {
  const buffer = await readFile(tarball)
  const { messages } = await publint({
    pack: {
      tarball: buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength
      ),
    },
    level: "warning",
  })
  return messages.map((m) => `${m.code} ${m.path.join(".")}`)
}

describe("simetra", () => {
  let consumer: string

  beforeAll(async () => {
    consumer = await installConsumer([tarballs.simetra])
  })

  it("exposes only the built tiers", async () => {
    const manifest = await readPackedManifest(tarballs.simetra)
    expect(Object.keys(manifest.exports as object).sort()).toEqual([
      "./compiler",
      "./data",
      "./data/centrifugo",
      "./data/react",
      "./eslint",
      "./model",
      "./schema",
      "./schemas/*",
      "./server",
      "./server/signals",
      "./shell",
      "./shell/agent-oauth",
      "./shell/agent-oauth/schema.sql",
      "./shell/mcp",
      "./ui",
      "./ui/calendar",
      "./ui/model",
      "./ui/styles.css",
      "./ui/theme.css",
    ])
    expect(manifest.private).toBeUndefined()
    expect(JSON.stringify(manifest)).not.toContain("workspace:")
  })

  it("ships dist, schemas and the licence, not sources or tests", async () => {
    const files = await listPackedFiles(tarballs.simetra)
    for (const f of [
      "dist/model/index.js",
      "dist/model/index.d.ts",
      "dist/compiler/index.js",
      "dist/data/index.js",
      "dist/data/index.d.ts",
      "dist/data/react/index.js",
      "dist/data/react/index.d.ts",
      "dist/data/centrifugo/index.js",
      "dist/data/centrifugo/index.d.ts",
      "dist/schema/index.js",
      "dist/server/index.js",
      "dist/server/index.d.ts",
      "dist/server/signals/index.js",
      "dist/server/signals/index.d.ts",
      "dist/ui/index.js",
      "dist/ui/index.d.ts",
      "dist/ui/styles.css",
      "dist/ui/theme.css",
      "dist/ui/model/index.js",
      "dist/ui/model/index.d.ts",
      "dist/ui/calendar/index.js",
      "dist/ui/calendar/index.d.ts",
      "dist/shell/index.js",
      "dist/shell/index.d.ts",
      "dist/shell/agent-oauth/index.js",
      "dist/shell/agent-oauth/index.d.ts",
      "dist/shell/agent-oauth/schema.sql",
      "dist/shell/mcp/index.js",
      "dist/shell/mcp/index.d.ts",
      "dist/eslint/index.js",
      "dist/eslint/index.d.ts",
      "schemas/catalogs.schema.json",
      "LICENSE",
      "README.md",
    ])
      expect(files).toContain(f)
    expect(
      files.filter((f) => f.startsWith("src/") || f.includes("__tests__"))
    ).toEqual([])
  })

  it("resolves both stylesheet entries and the @import between them", async () => {
    const script = [
      'import { readFileSync } from "node:fs"',
      'const styles = import.meta.resolve("simetra/ui/styles.css")',
      'const theme = import.meta.resolve("simetra/ui/theme.css")',
      'const target = /@import "([^"]+)"/.exec(readFileSync(new URL(styles), "utf8"))[1]',
      "const imported = new URL(target, styles).href",
      'console.log(imported === theme && readFileSync(new URL(imported), "utf8").includes("@layer simetra"))',
    ].join("\n")
    const { stdout } = await exec(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe("true")
  })

  it("each tier is self-contained in dist", async () => {
    // Спільний чанк між ярусами = друга копія модуля в рантаймі споживача
    // (реєстр видів, схеми Zod), бо ярус імпортує інший ярус через `simetra/<ярус>`
    const js = (await listPackedFiles(tarballs.simetra)).filter((f) =>
      f.endsWith(".js")
    )
    // Винятки — чанки зі спільним станом-одинаком, який два входи одного
    // яруса мусять ділити, а не мати кожен свій: `handle` (`simetra/data` і
    // `simetra/data/react` — `WeakMap` хендлів рантайму, лічильник id
    // мутацій і `WeakMap` джерел стану мутацій у `mutation-status`: його
    // пише журнал (`overlay`, `simetra/data`), а читає `useMutation`
    // (`simetra/data/react`), тож копія мусить бути одна; `errors.ts` —
    // тотожність класу `DataError` між `simetra/data` і `simetra/data/react`)
    // і `channel-grant` (`simetra/server` і `simetra/server/signals`
    // — `WeakSet` клейма гранту каналів), або одне складання без стану, яке
    // два входи одного яруса ділять навмисно (`card-reader`); кожен такий чанк
    // названо тут із причиною. Тому кожен чанк несе рівно свої
    // модулі: журнал (`overlay`) чи інший модуль без спільного стану там —
    // код входу, що втік у спільний чанк.
    const CHUNKS: Record<string, string[]> = {
      handle: [
        // `handle.ts` імпортує `errors.ts`, тож бандлер ставить залежність
        // першою: порядок — порядок залежностей, а набір модулів — інваріант.
        "src/data/errors.ts",
        "src/data/runtime/handle.ts",
        "src/data/store/mutation-status.ts",
        // Без стану, одна копія: залежність `closed-mutation` (`notSent`).
        "src/data/store/write-fate.ts",
        "src/data/store/closed-mutation.ts",
      ],
      "channel-grant": ["src/server/signals/grant.ts"],
      // Без стану: знімок картки складає одне місце для `cardReader`
      // (`simetra/data`) і `useRow` (`simetra/data/react`).
      "card-reader": ["src/data/views.ts", "src/data/card-reader.ts"],
    }
    const chunkOf = (f: string) =>
      Object.keys(CHUNKS).find((name) =>
        new RegExp(`^dist/${name}-[^/]+\\.js$`).test(f)
      )
    expect(
      js.filter(
        (f) =>
          !/^dist\/(model|compiler|data|schema|server|ui|shell|eslint)\//.test(
            f
          ) && chunkOf(f) === undefined
      )
    ).toEqual([])
    for (const [name, modules] of Object.entries(CHUNKS)) {
      const shared = js.filter((f) => chunkOf(f) === name)
      expect(shared, name).toHaveLength(1)
      const { stdout } = await exec("tar", [
        "-xOzf",
        tarballs.simetra,
        `package/${shared[0]!}`,
      ])
      // Маркер модуля `// src/…` бандлер ставить перед кодом кожного модуля.
      expect(
        [...stdout.matchAll(/^\/\/ (src\/\S+\.ts)$/gm)].map((m) => m[1]),
        name
      ).toEqual(modules)
    }
  })

  it("declares react, react-dom, react-virtual, react-router, Base UI, headless-tree, Lucide, the calendar library, centrifuge, the MCP SDK, oidc-provider, srvx and eslint as the only peers, all optional", async () => {
    const m = await readPackedManifest(tarballs.simetra)
    expect(m.peerDependencies).toEqual({
      // Точна версія (Р-F4-8): адаптер спирається на опції SDK саме 2.4.0
      "@modelcontextprotocol/server": "2.4.0",
      // Точні версії: вхід `./shell/agent-oauth` спирається на внутрішню межу
      // читання тіла й сховище саме цих версій
      "oidc-provider": "9.12.2",
      srvx: "1.0.8",
      "@base-ui/react": "^1.10.0",
      "@headless-tree/core": "^1.8.1",
      "@headless-tree/react": "^1.8.1",
      "@internationalized/date": "^3.12.4",
      "react-aria-components": "^1.23.0",
      "lucide-react": "^1.94.0",
      centrifuge: "^5.8.0",
      eslint: "^10.14.0",
      "@tanstack/react-router": "^1.170.46",
      "@tanstack/react-virtual": "^3.14.26",
      react: "^19.3.1",
      "react-dom": "^19.3.1",
    })
    // Серверний споживач peer-ів не ставить
    expect(
      Object.values(
        m.peerDependenciesMeta as Record<string, { optional?: boolean }>
      ).map((v) => v.optional)
    ).toEqual(Array(15).fill(true))
    expect(Object.keys(m.peerDependenciesMeta as object).sort()).toEqual(
      Object.keys(m.peerDependencies as object).sort()
    )
  })

  it("imports every server-side tier and simetra/data in plain Node without the peer", async () => {
    const { stdout } = await exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'await import("simetra/server"); await import("simetra/server/signals"); await import("simetra/data"); await import("simetra/ui/model")',
      ],
      { cwd: consumer }
    )
    expect(stdout).toBe("")
    // Серверний споживач не ставить ні React, ні `centrifuge`, ні бібліотек
    // інтерфейсу.
    for (const peer of [
      "react",
      "centrifuge",
      "@base-ui/react",
      "lucide-react",
    ]) {
      await expect(
        readFile(join(consumer, `node_modules/${peer}/package.json`))
      ).rejects.toThrow()
    }
  })

  // `eslint` — peer лише заради типів: правила вантажаться без нього
  it("imports simetra/eslint in plain Node without the peer", async () => {
    const { stdout } = await exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const e = await import("simetra/eslint"); console.log(typeof e.simetraInterface, typeof e.simetraPlugin)',
      ],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe("function object")
    await expect(
      readFile(join(consumer, "node_modules/eslint/package.json"))
    ).rejects.toThrow()
  })

  // `oidc-provider` і `srvx` — необов'язкові peer: вхід вантажить їх лише в
  // `createAgentOauth`. Тут їх немає, тож статичний імпорт упав би.
  it("imports simetra/shell/agent-oauth in plain Node without its peers", async () => {
    for (const peer of ["oidc-provider", "srvx"]) {
      await expect(
        readFile(join(consumer, `node_modules/${peer}/package.json`))
      ).rejects.toThrow("ENOENT")
    }
    const script = [
      'const outcome = await import("simetra/shell/agent-oauth").then((m) => Object.keys(m).sort().join(), (e) => String(e))',
      "console.log(outcome)",
    ].join("\n")
    const { stdout } = await exec(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe(
      "AGENT_MCP_PATH,agentOauthKeys,createAgentOauth,isAgentEntryPath,withAgentOauth"
    )
  })

  it("imports every tier in plain Node", async () => {
    const script = [
      'const model = await import("simetra/model")',
      'const compiler = await import("simetra/compiler")',
      'const schema = await import("simetra/schema")',
      'const server = await import("simetra/server")',
      "console.log([model, compiler, schema, server].map((m) => Object.keys(m).length > 0).join())",
    ].join("\n")
    const { stdout } = await exec(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe("true,true,true,true")
  })

  it("simetra/server/signals exposes the token port, not the grant constructor", async () => {
    // Грант дає лише `runtime.authorizeChannels`: конструктор у публічному
    // вході дав би токен на будь-який канал без перевірки прав.
    const { stdout } = await exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const s = await import("simetra/server/signals"); console.log(Object.keys(s).sort().join())',
      ],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe(
      "SIGNALS_JWKS_PATH,SIGNAL_TOKEN_TTLS,SignalTokenError,createCentrifugoTokens,signingKeyProblem"
    )
  })

  it("no entry importable in plain Node exposes the grant constructor or its brand check", async () => {
    // Входи `ui` і `shell` тягнуть peer-и React: їх цей споживач не ставить.
    const script = [
      'const entries = ["model", "compiler", "schema", "server", "server/signals", "data"]',
      "const names = await Promise.all(entries.map(async (e) => Object.keys(await import(`simetra/${e}`))))",
      "console.log(names.flat().filter((n) => /ChannelGrant/.test(n)).join())",
    ].join("\n")
    const { stdout } = await exec(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe("")
  })

  it("the token port of simetra/server/signals accepts a grant of simetra/server's runtime and refuses a forged one", async () => {
    // Один `WeakSet` клейма на обидва входи (чанк `channel-grant`): з копією
    // на вхід порт відхилив би справжній грант як підробку. Порт-фейк
    // відповідає створенню рантайму й транзакції `authorizeChannels`.
    const script = `
const { createCommandRuntime } = await import("simetra/server")
const { createCentrifugoTokens } = await import("simetra/server/signals")
const USER = "44444444-4444-4444-8444-444444444444"
const CHANNEL = "simetra-gate"
const CATALOG = { format: 1, sortLanguage: "en-US", timezone: "UTC", platformVersion: "0.0.0-test", snapshotHash: "gate", scopeKinds: false, objects: [] }
const FACTS = ["owner", "superuser", "bypassrls", "createrole", "server_files", "read_all_data", "write_all_data", "database_owner", "provider_login"]
const rowsOf = (text) =>
  text.includes("AS function_exists") ? [{ schema_exists: "t", function_exists: "t" }]
  : text.includes("AS provider_login") ? [Object.fromEntries(FACTS.map((f) => [f, "f"]))]
  : text.includes("pg_has_role") ? [{ member: "t" }]
  : text.includes("applied_runtime_catalog") ? [{ applied: JSON.stringify({ catalog: CATALOG }) }]
  : text.includes("current_user_id") ? [{ user_id: USER }]
  : text.includes("signal_topic_allowed") ? [{ channel: CHANNEL }]
  : []
const database = {
  connect: async () => ({
    query: async (text) => ({ rows: rowsOf(text), command: text.split(" ")[0] }),
    release() {},
  }),
}
const runtime = await createCommandRuntime({
  database,
  catalog: CATALOG,
})
const grant = await runtime.authorizeChannels({ sub: USER, is_anonymous: false }, [CHANNEL])
const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
const tokens = await createCentrifugoTokens({
  keys: [{ kid: "k1", privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey), addedAt: new Date(0) }],
  audience: "centrifugo:gate",
  issuer: "http://127.0.0.1:3000",
})
const signed = (await tokens.channelTokens(grant)).map((t) => t.channel)
const forged = await tokens.channelTokens({ subject: USER, channels: [CHANNEL] }).then(() => "signed", (e) => e.code)
console.log(JSON.stringify({ signed, forged }))
`
    const { stdout } = await exec(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: consumer }
    )
    expect(JSON.parse(stdout)).toEqual({
      signed: ["simetra-gate"],
      forged: "signals.forged-grant",
    })
  })

  it("passes publint", async () => {
    expect(await publintMessages(tarballs.simetra)).toEqual([])
  })

  it("passes arethetypeswrong (esm-only)", async () => {
    // attw завершується ненульовим кодом на будь-якій проблемі резолву типів
    await expect(
      exec(join(import.meta.dirname, "../../node_modules/.bin/attw"), [
        tarballs.simetra,
        "--profile",
        "esm-only",
        "--format",
        "ascii",
        // Стилі й `schema.sql` — не JS і типів не мають, як модуль не
        // резолвляться: стилі та їхній `@import` перевіряє окремий кейс вище,
        // `schema.sql` — перелік файлів тарболу
        "--exclude-entrypoints",
        "shell/agent-oauth/schema.sql",
        "ui/styles.css",
        "ui/theme.css",
      ])
    ).resolves.toBeDefined()
  })
})

/** Вміст файлів tarball-а під `dir` із заданим закінченням імені. */
async function packedSources(
  tarball: string,
  dir: string,
  suffix: string
): Promise<Map<string, string>> {
  const files = (await listPackedFiles(tarball)).filter(
    (f) => f.startsWith(dir) && f.endsWith(suffix)
  )
  const sources = new Map<string, string>()
  for (const f of files) {
    // Бандл ярусу з WASM-парсером більший за типові 1 МБ буфера
    const { stdout } = await exec("tar", ["-xOzf", tarball, `package/${f}`], {
      maxBuffer: 128 * 1024 * 1024,
    })
    sources.set(f, stdout)
  }
  return sources
}

/** Голі специфікатори статичних і динамічних імпортів модуля ES. */
function bareSpecifiers(source: string): string[] {
  // `from` у лапках — значення рядка (`kind: "from"`), а не оператор імпорту
  const found = [
    ...source.matchAll(/(?<!["'])\bfrom\s*["']([^"']+)["']/g),
    ...source.matchAll(/\bimport\s*\(?\s*["']([^"']+)["']/g),
  ].map((m) => m[1])
  return [...new Set(found.filter((s) => !s.startsWith(".")))].sort()
}

// Пара «поточні» звіту П0 (а) і Vite з нижньою межею збирача шаблону host-а
const HOST_STACK = {
  "@tanstack/react-router": "1.170.46",
  "@tanstack/react-start": "1.169.4",
  "react-dom": "19.3.1",
  vite: "8.3.6",
}

// Бібліотеки зі станом на рівні модуля, які імпортують і host, і пакет
// (правило списку звіту П0 (а), `docs/architecture/release.md` «Що в пакеті»): друга копія кожної з них —
// другий кеш, реєстр чи контекст React у тому самому бандлі
const SINGLE_COPY = ["react", "react-dom", "zod", "simetra"]

const MODULE_IDS = "module-ids.json"

/**
 * Клієнтський вхід host-а. Кожна бібліотека списку єдиності вжита
 * по-справжньому, інакше tree-shaking прибрав би її модулі й гейт пройшов би
 * вхолосту.
 */
const HOST_FILES = {
  "index.html":
    '<!doctype html><div id="root"></div><script type="module" src="/src/main.js"></script>\n',
  // Плагін лише пише id модулів кожного чанка; розбирає їх тест, тож правило
  // коренів одне й живе в репо
  "vite.config.mjs": `import { writeFileSync } from "node:fs"
export default {
  logLevel: "warn",
  build: {
    rolldownOptions: {
      plugins: [
        {
          name: "module-ids",
          generateBundle(_options, bundle) {
            const ids = Object.values(bundle).flatMap((c) =>
              c.type === "chunk" ? c.moduleIds : []
            )
            writeFileSync(${JSON.stringify(MODULE_IDS)}, JSON.stringify(ids))
          },
        },
      ],
    },
  },
}
`,
  "src/main.js": `import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { createDataRuntime } from "simetra/data"
import { z } from "zod"

const runtime = createDataRuntime({
  catalog: {
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    platformVersion: "0.0.0-test",
    scopeKinds: false,
    snapshotHash: "gate",
    objects: [],
  },
  transport: async () => ({ ok: true, value: null }),
  subject: "gate",
})
const shape = z.object({ subject: z.string() })

function App() {
  return createElement("pre", null, shape.parse(runtime).subject)
}

createRoot(document.getElementById("root")).render(createElement(App))
`,
}

describe("simetra/data", () => {
  it("public declarations do not reference @tanstack", async () => {
    // Типи `simetra/data` — контракт пакета: ні бібліотек, ні внутрішніх
    // типів ядра. Межа слова: публічне `onSessionChanged` дозволене.
    const dts = await packedSources(tarballs.simetra, "dist/data/", ".d.ts")
    expect([...dts.keys()]).toContain("dist/data/index.d.ts")
    expect(
      [...dts].filter(([, s]) => s.includes("@tanstack/")).map(([f]) => f)
    ).toEqual([])
    expect(
      [...dts]
        .filter(([, s]) =>
          /\b(CoreSession|Session|Scope|ObjectStore|SectionStore)\b/.test(s)
        )
        .map(([f]) => f)
    ).toEqual([])
  })

  it("public declarations of the hooks entry carry no session or store types", async () => {
    // Входи `data` і `data/react` ділять спільний чанк декларацій у корені
    // `dist`, тож дивимось і його.
    const dts = [
      ...(await packedSources(tarballs.simetra, "dist/", ".d.ts")),
    ].filter(([f]) => /^dist\/(data\/|[^/]+\.d\.ts$)/.test(f))
    expect(dts.map(([f]) => f)).toContain("dist/data/react/index.d.ts")
    expect(
      dts
        .filter(
          ([, s]) =>
            s.includes("@tanstack/") ||
            /\b(CoreSession|Session|Scope|ObjectStore|SectionStore)\b/.test(s)
        )
        .map(([f]) => f)
    ).toEqual([])
  })

  it("imports peers by bare specifiers instead of bundling them", async () => {
    // Вбудована копія peer-а — друга копія в бандлі споживача, якої граф
    // модулів не покаже: вона лежить у корені `simetra`
    const m = await readPackedManifest(tarballs.simetra)
    // Peer-и інших входів (роутер — лише `./shell`, virtual — лише `./ui`)
    // у `dist/data` потрапляти не мають. `centrifuge` дозволено лише тому, що
    // `simetra/data/centrifugo` — окремий вхід, що його імпортує за задумом.
    const allowed = new Set([
      ...Object.keys(m.peerDependencies as object).filter(
        (p) =>
          !p.startsWith("@tanstack/") &&
          !p.startsWith("@headless-tree/") &&
          p !== "eslint" &&
          p !== "@base-ui/react" &&
          p !== "lucide-react" &&
          p !== "@internationalized/date" &&
          p !== "react-aria-components" &&
          p !== "oidc-provider" &&
          p !== "srvx"
      ),
      "simetra/model",
    ])
    const specifiers = [
      ...(await packedSources(tarballs.simetra, "dist/data/", ".js")).values(),
    ].flatMap(bareSpecifiers)
    // Без цього перелік міг би бути порожнім і перевірка нічого б не казала
    expect(specifiers).toContain("simetra/model")
    expect(specifiers.filter((s) => !allowed.has(s))).toEqual([])
  })

  it("the ui entry imports only its peers, the T4 entries and the T0 model", async () => {
    const m = await readPackedManifest(tarballs.simetra)
    // Роутер — peer лише входу `./shell`, тож у `dist/ui` йому не місце.
    const allowed = new Set([
      ...Object.keys(m.peerDependencies as object).filter(
        (p) =>
          p !== "@tanstack/react-router" &&
          p !== "centrifuge" &&
          p !== "eslint" &&
          p !== "oidc-provider" &&
          p !== "srvx" &&
          // Календар — окремий вхід: без нього `simetra/ui` їх не потребує
          p !== "@internationalized/date" &&
          p !== "react-aria-components"
      ),
      "simetra/data/react",
      // Порівняння пари «номер і епоха» належить ядру (`rowNewerThanBase`), а
      // T5 імпортує вниз: чернетка кличе його, а не повторює.
      "simetra/data",
      // Субшляхи peer-а названо поіменно: лише ті, що є в переліку T5
      "@base-ui/react/button",
      "@base-ui/react/select",
      "@base-ui/react/autocomplete",
      "@base-ui/react/combobox",
      "@base-ui/react/popover",
      "@base-ui/react/dialog",
      "@base-ui/react/alert-dialog",
      "@base-ui/react/menu",
      "@base-ui/react/tabs",
      // Межа ярусів дозволяє T5 імпортувати вниз; T0 залежить лише від `zod`,
      // а план вимагає кодек T0 (каталог клієнта) у хостах.
      "simetra/model",
      // Модулі форми — окремий вхід, а не копія в `dist/ui/index`.
      "simetra/ui/model",
    ])
    const sources = async (suffix: string) =>
      [...(await packedSources(tarballs.simetra, "dist/ui/", suffix))].filter(
        ([f]) => !f.startsWith("dist/ui/calendar/")
      )
    const specifiers = (await sources(".js")).flatMap(([, source]) =>
      bareSpecifiers(source)
    )
    // Типи теж: застосунок без календаря не ставить його бібліотеки
    for (const [f, source] of await sources(".d.ts"))
      expect(source, f).not.toMatch(/react-aria|@internationalized/)
    expect(specifiers).toContain("@tanstack/react-virtual")
    expect(specifiers).toContain("@base-ui/react/button")
    expect(specifiers).toContain("@base-ui/react/select")
    expect(specifiers).toContain("@base-ui/react/combobox")
    expect(specifiers).toContain("simetra/ui/model")
    expect(specifiers.filter((s) => !allowed.has(s))).toEqual([])
  })

  it("the calendar entry imports its library, React and nothing of the platform", async () => {
    const js = await packedSources(tarballs.simetra, "dist/ui/calendar/", ".js")
    expect([...js.keys()]).toEqual(["dist/ui/calendar/index.js"])
    expect(new Set([...js.values()].flatMap(bareSpecifiers))).toEqual(
      new Set(["@internationalized/date", "react", "react-aria-components"])
    )
  })

  it("the ui entry does not expose the card draft hook", async () => {
    // Чернетка належить одному власникові лише під ключем `CardHost`; голий
    // хук після заміни рантайму переніс би чернетку суб'єкта A до B.
    const names = async (suffix: string): Promise<string[]> => {
      const sources = await packedSources(tarballs.simetra, "dist/ui/", suffix)
      const index = sources.get(`dist/ui/index${suffix}`) ?? ""
      // Експортовані імена: списки `export { … }` / `export type { … }` і
      // оголошення `export declare …`; коментарі й тіла модуля не рахуються.
      const listed = [...index.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)]
        .flatMap((m) => m[1]!.split(","))
        .map((n) =>
          n
            .trim()
            .split(/\s+as\s+/)
            .at(-1)!
        )
      const declared = [
        ...index.matchAll(/export\s+declare\s+\w+\s+(\w+)/g),
      ].map((m) => m[1]!)
      return [...listed, ...declared].filter((n) => n !== "")
    }
    for (const suffix of [".js", ".d.ts"]) {
      const exported = await names(suffix)
      expect(exported).toContain("CardHost")
      expect(exported).toContain("useExitQuestion")
      expect(exported).not.toContain("ExitDialog")
      expect(exported).not.toContain("useCardForm")
    }
  })

  it("the shell entry imports only its peers and the lower tiers", async () => {
    const m = await readPackedManifest(tarballs.simetra)
    // `centrifuge` у переліку лише тому, що `simetra/data/centrifugo` — окремий
    // вхід; shell його не імпортує, але перелік peer-ів ширший за вхід.
    const allowed = new Set([
      ...Object.keys(m.peerDependencies as object).filter(
        (p) => p !== "eslint" && p !== "oidc-provider" && p !== "srvx"
      ),
      "simetra/data",
      "simetra/data/react",
      "simetra/model",
      "simetra/ui",
      "simetra/ui/model",
    ])
    // `dist/shell/mcp` і `dist/shell/agent-oauth` — окремі входи зі своїми
    // перевірками
    const specifiers = [
      ...(await packedSources(tarballs.simetra, "dist/shell/", ".js")),
    ]
      .filter(
        ([f]) =>
          !f.startsWith("dist/shell/mcp/") &&
          !f.startsWith("dist/shell/agent-oauth/")
      )
      .flatMap(([, source]) => bareSpecifiers(source))
    expect(specifiers).toContain("@tanstack/react-router")
    expect(specifiers.filter((s) => !allowed.has(s))).toEqual([])
  })

  // Споживач лінту ставить лише `eslint` і `typescript-eslint`, тож вхід не
  // має жодного імпорту під час виконання. Не `bareSpecifiers`: тексти
  // повідомлень самі містять `from "simetra/…"`
  it("the eslint entry imports nothing at runtime", async () => {
    const js = await packedSources(tarballs.simetra, "dist/eslint/", ".js")
    expect([...js.keys()]).toEqual(["dist/eslint/index.js"])
    const source = js.get("dist/eslint/index.js")!
    // Без цього порожній файл пройшов би перевірку
    expect(source).toMatch(/^export\b/m)
    expect(
      source.match(/^(?:import\b|export\b[^"'\n]*\bfrom\b).*$|\bimport\s*\(/gm)
    ).toBeNull()
  })

  // SDK MCP — необов'язковий peer лише входу `simetra/shell/mcp` (спека П4-F §5.4).
  it("the shell/mcp entry imports only the MCP SDK and the lower tiers", async () => {
    const allowed = new Set([
      "@modelcontextprotocol/server",
      "simetra/model",
      "simetra/server",
    ])
    const specifiers = [
      ...(
        await packedSources(tarballs.simetra, "dist/shell/mcp/", ".js")
      ).values(),
    ].flatMap(bareSpecifiers)
    expect(specifiers).toContain("@modelcontextprotocol/server")
    expect(specifiers.filter((s) => !allowed.has(s))).toEqual([])
  })

  // `pg` і `better-auth` дає host: пул — структурним типом, сесію — функцією
  it("the shell/agent-oauth entry imports only its peers and the lower tiers", async () => {
    const allowed = new Set([
      "node:crypto",
      "node:dns",
      "node:https",
      "node:net",
      "node:util",
      "oidc-provider",
      "simetra/model",
      "simetra/server",
      "srvx/node",
    ])
    const specifiers = [
      ...(
        await packedSources(tarballs.simetra, "dist/shell/agent-oauth/", ".js")
      ).values(),
    ].flatMap(bareSpecifiers)
    expect(specifiers).toContain("oidc-provider")
    expect(specifiers).toContain("srvx/node")
    expect(specifiers.filter((s) => !allowed.has(s))).toEqual([])
  })

  it("public declarations of shell/agent-oauth name no library of the core or the host", async () => {
    const dts = await packedSources(
      tarballs.simetra,
      "dist/shell/agent-oauth/",
      ".d.ts"
    )
    expect([...dts.keys()]).toEqual(["dist/shell/agent-oauth/index.d.ts"])
    const source = dts.get("dist/shell/agent-oauth/index.d.ts")!
    expect(source).toContain("AgentOauthPool")
    expect(bareSpecifiers(source)).toEqual(["simetra/model"])
    // JSDoc називає `pg.Pool` і `oidc-provider` прозою; у самих типах — ні
    expect(source.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(
      /oidc-provider|better-auth|\bpg\b/
    )
  })
})

// Better Auth і kysely — тестова залежність `simetra`: жоден
// тарбол не оголошує їх і жоден файл `dist` не імпортує
describe("test-only auth dependencies", () => {
  const BANNED = /^(?:better-auth|kysely)(?:\/|$)/

  it.each(["simetra", "designer"] as const)(
    "the %s tarball declares neither better-auth nor kysely",
    async (name) => {
      const m = await readPackedManifest(tarballs[name])
      for (const field of [
        "dependencies",
        "peerDependencies",
        "optionalDependencies",
      ])
        expect(
          Object.keys((m[field] as object | undefined) ?? {}).filter((d) =>
            BANNED.test(d)
          ),
          field
        ).toEqual([])
    }
  )

  it.each(["simetra", "designer"] as const)(
    "no file of dist in the %s tarball imports them",
    async (name) => {
      const sources = [
        ...(await packedSources(tarballs[name], "dist/", ".js")).values(),
        ...(await packedSources(tarballs[name], "dist/", ".d.ts")).values(),
      ]
      // Без файлів перевірка нічого б не казала
      expect(sources.length).toBeGreaterThan(0)
      expect(
        sources.flatMap(bareSpecifiers).filter((s) => BANNED.test(s))
      ).toEqual([])
    }
  )
})

describe("simetra/data in a pnpm host", () => {
  let consumer: string

  beforeAll(async () => {
    const m = await readPackedManifest(tarballs.simetra)
    const dev = m.devDependencies as Record<string, string>
    // Peer-и — точними версіями, проти яких пакет іде у своїх тестах
    const peers = Object.fromEntries(
      Object.keys(m.peerDependencies as object)
        // `centrifuge` — peer лише входу `./data/centrifugo`; його ставить
        // окремий споживач нижче
        .filter((p) => p !== "centrifuge")
        .map((p) => [p, dev[p]])
    )
    const zod = (m.dependencies as Record<string, string>).zod
    // pnpm, а не npm: пласка розкладка npm дедуплікує сама, і гейт там
    // пройшов би вхолосту (звіт П0 (а))
    consumer = await installConsumer([tarballs.simetra], "pnpm", {
      dependencies: { ...peers, ...HOST_STACK, zod },
      files: HOST_FILES,
    })
  })

  it("imports simetra/data in plain Node", async () => {
    const { stdout } = await exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const d = await import("simetra/data"); console.log(typeof d.createDataRuntime)',
      ],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe("function")
  })

  it("imports simetra/data/react in plain Node with the peer", async () => {
    const { stdout } = await exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const r = await import("simetra/data/react"); const d = await import("simetra/data"); console.log([typeof r.useRows, typeof r.useRow, typeof r.useCan, typeof r.DataRuntimeProvider, typeof d.createRuntimeHolder, typeof d.RIGHTS_JITTER_MS, typeof d.MAX_BATCH_MS, typeof d.DEFAULT_CORE_LIMITS].join())',
      ],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe(
      "function,function,function,function,function,number,number,object"
    )
  })

  // SDK MCP ставиться тут як peer за dev-версією: запакований вхід
  // `simetra/shell/mcp` мусить імпортуватися в споживачі pnpm.
  it("imports simetra/shell/mcp in plain Node with the MCP SDK", async () => {
    const { stdout } = await exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const m = await import("simetra/shell/mcp"); console.log(typeof m.createMcpEntry)',
      ],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe("function")
  })

  // Запаковане ядро над справжніми peer: чанк `core` знаходить обидві
  // бібліотеки й віддає метадані з походженням застосунку
  it("creates the core of simetra/shell/agent-oauth in plain Node with its peers", async () => {
    const script = [
      'import { generateKeyPairSync } from "node:crypto"',
      'const { agentOauthKeys, createAgentOauth } = await import("simetra/shell/agent-oauth")',
      'const { x, d } = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })',
      "const keys = agentOauthKeys({",
      '  SIMETRA_AGENT_OAUTH_COOKIE_KEYS: JSON.stringify(["k".repeat(32)]),',
      '  SIMETRA_AGENT_OAUTH_SIGNING_KEY: JSON.stringify({ kty: "OKP", crv: "Ed25519", x, d }),',
      "})",
      "const query = async () => ({ rows: [], rowCount: 0 })",
      'const core = await createAgentOauth({ origin: "https://app.test", pool: { query, connect: async () => ({ query, release() {} }) }, keys, verifySession: async () => null })',
      'const response = await core.fetch(new Request("https://app.test/.well-known/oauth-authorization-server"))',
      "console.log(response.status, (await response.json()).issuer)",
    ].join("\n")
    const { stdout } = await exec(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe("200 https://app.test")
  })

  it("imports simetra/ui in plain Node with the peers", async () => {
    const { stdout } = await exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const u = await import("simetra/ui"); console.log(typeof u.VirtualList, typeof u.Button, typeof u.TextField, typeof u.Notice)',
      ],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe("function function function function")
  })

  it("bundles one copy of each module-state library", async () => {
    await exec(join(consumer, "node_modules/.bin/vite"), ["build"], {
      cwd: consumer,
    })
    const ids = JSON.parse(
      await readFile(join(consumer, MODULE_IDS), "utf8")
    ) as string[]
    // Рівно один корінь: 0 — бібліотеку прибрав tree-shaking (гейт вхолосту),
    // 2+ — дві копії стану
    expect(
      Object.entries(packageRoots(ids, SINGLE_COPY)).filter(
        ([, roots]) => roots.length !== 1
      ),
      "packages whose bundle roots are not exactly one"
    ).toEqual([])
  })
})

describe("simetra/data/centrifugo in a host with centrifuge", () => {
  let consumer: string

  beforeAll(async () => {
    const m = await readPackedManifest(tarballs.simetra)
    const dev = m.devDependencies as Record<string, string>
    const zod = (m.dependencies as Record<string, string>).zod
    // Окремий споживач: наявні без `centrifuge`, бо вхід `simetra/data` не
    // повинен його вимагати
    consumer = await installConsumer([tarballs.simetra], "pnpm", {
      dependencies: { centrifuge: dev.centrifuge, zod },
      // Скрипт збірки `protobufjs` (залежність `centrifuge`) не потрібен
      // імпорту; рішення те саме, що в `pnpm-workspace.yaml` репо
      allowBuilds: { protobufjs: false },
    })
  })

  it("imports simetra/data/centrifugo in plain Node with the peer", async () => {
    const { stdout } = await exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const c = await import("simetra/data/centrifugo"); console.log(typeof c)',
      ],
      { cwd: consumer }
    )
    expect(stdout.trim()).toBe("object")
  })
})

describe("@simetrajs/designer", () => {
  let consumer: string
  let bin: string
  const run = (args: string[]) => exec(bin, args, { cwd: consumer })

  beforeAll(async () => {
    consumer = await installConsumer([tarballs.simetra, tarballs.designer])
    // Симлінк, який створив npm, а не `node dist/main.js`: так його запускає споживач
    bin = join(consumer, "node_modules/.bin/simetra")
    await cp(
      join(REPO, "examples/reference/metadata"),
      join(consumer, "metadata"),
      { recursive: true }
    )
  })

  it("pins simetra to its own version and has no dev launcher deps", async () => {
    const m = await readPackedManifest(tarballs.designer)
    const s = await readPackedManifest(tarballs.simetra)
    expect(m.version).toBe(s.version) // lockstep, Р1
    expect((m.dependencies as Record<string, string>).simetra).toBe(s.version)
    expect(m.dependencies).not.toHaveProperty("tsx")
    expect(m.bin).toEqual({ simetra: "./dist/main.js" })
  })

  it("ships dist and both consumer skills, not the dev launcher", async () => {
    const files = await listPackedFiles(tarballs.designer)
    for (const f of [
      "dist/main.js",
      "skills/simetra-metadata/SKILL.md",
      "skills/simetra-adoption/SKILL.md",
      "LICENSE",
      "README.md",
    ])
      expect(files).toContain(f)
    expect(files.filter((f) => /^(bin|src)\//.test(f))).toEqual([])
  })

  it("--version prints the package version", async () => {
    const { version } = await readPackedManifest(tarballs.designer)
    const { stdout } = await run(["--version"])
    expect(stdout.trim()).toBe(version)
  })

  it("compiles the reference metadata", async () => {
    const { stdout } = await run(["compile", "metadata"])
    expect(stdout).toContain("0 error(s)")
  })

  it("fix writes $schema that resolves inside node_modules/simetra", async () => {
    const file = join(consumer, "metadata/catalogs/Currency/Currency.meta.json")
    const json = JSON.parse(await readFile(file, "utf8")) as Record<
      string,
      unknown
    >
    delete json.$schema
    await writeFile(file, JSON.stringify(json, null, 2))
    await run(["fix", "metadata"])
    const { $schema } = JSON.parse(await readFile(file, "utf8"))
    const target = resolve(dirname(file), $schema)
    expect(
      target.startsWith(join(consumer, "node_modules/simetra/schemas") + sep)
    ).toBe(true)
    await expect(readFile(target, "utf8")).resolves.toContain('"$schema"')
  })

  it("serves tools over MCP", async () => {
    const client = new Client({ name: "packaging-gate", version: "0" })
    await client.connect(
      new StdioClientTransport({
        command: bin,
        args: ["mcp", "metadata", "--read-only"],
        cwd: consumer,
      })
    )
    try {
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name)).toContain("compile")
    } finally {
      await client.close()
    }
  })

  it("passes publint", async () => {
    expect(await publintMessages(tarballs.designer)).toEqual([])
  })

  it("passes arethetypeswrong (esm-only)", async () => {
    // attw завершується ненульовим кодом на будь-якій проблемі резолву типів
    await expect(
      exec(join(import.meta.dirname, "../../node_modules/.bin/attw"), [
        tarballs.designer,
        "--profile",
        "esm-only",
        "--format",
        "ascii",
      ])
    ).resolves.toBeDefined()
  })

  it("ships the testing entry and keeps bin unchanged", async () => {
    const files = await listPackedFiles(tarballs.designer)
    expect(files).toContain("dist/testing/index.js")
    expect(files).toContain("dist/testing/index.d.ts")
    const m = await readPackedManifest(tarballs.designer)
    expect(Object.keys(m.exports as object)).toEqual([
      "./testing",
      // Без явного subpath `exports` закрив би `package.json` для
      // `require.resolve` скриптів шаблону (`simetraBin`)
      "./package.json",
    ])
  })

  // Тести `init` нижче йдуть по черзі над тим самим проєктом споживача
  it("init links the skills and writes MCP configs", async () => {
    await run(["init", "--agents", AGENTS])
    const skills = await packedSkills(tarballs.designer)
    expect(skills.length).toBeGreaterThan(0)
    for (const dir of SKILL_DIRS)
      for (const name of skills) {
        const link = join(consumer, dir, name)
        expect(await readlink(link)).toBe(skillTarget(name))
        await expect(
          readFile(join(link, "SKILL.md"), "utf8")
        ).resolves.toContain(`name: ${name}`)
      }
    for (const file of CONFIGS)
      await expect(readFile(join(consumer, file), "utf8")).resolves.toBeTruthy()
  })

  it("init --check is green and a second init changes nothing", async () => {
    await run(["init", "--check", "--agents", AGENTS])
    const read = () =>
      Promise.all(CONFIGS.map((f) => readFile(join(consumer, f))))
    const before = await read()
    await run(["init", "--agents", AGENTS])
    expect(await read()).toEqual(before)
  })

  it("the configured MCP server starts", async () => {
    expect(await configuredServerTools(consumer)).toContain("compile")
  })

  it("a package update flows through the links", async () => {
    const { version } = await readPackedManifest(tarballs.designer)
    const marker = "<!-- packaging-gate update marker -->"
    const updated = await repackWithVersion(
      tarballs.designer,
      `${version}-update.0`,
      (dir) =>
        appendFile(
          join(dir, "skills/simetra-metadata/SKILL.md"),
          `\n${marker}\n`
        )
    )
    await exec(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", updated],
      { cwd: consumer }
    )
    for (const dir of SKILL_DIRS) {
      const link = join(consumer, dir, "simetra-metadata")
      expect(await readlink(link)).toBe(skillTarget("simetra-metadata"))
      await expect(readFile(join(link, "SKILL.md"), "utf8")).resolves.toContain(
        marker
      )
    }
    await run(["init", "--check", "--agents", AGENTS])
  })
})

describe("@simetrajs/designer under pnpm", () => {
  let consumer: string

  beforeAll(async () => {
    consumer = await installConsumer(
      [tarballs.simetra, tarballs.designer],
      "pnpm"
    )
    await cp(
      join(REPO, "examples/reference/metadata"),
      join(consumer, "metadata"),
      { recursive: true }
    )
  })

  it("resolves simetra to the packed tarball, not the registry", async () => {
    // Без override designer з tarball-а біг би проти опублікованого simetra
    const entries = await readdir(join(consumer, "node_modules/.pnpm"))
    expect(entries.some((e) => e.startsWith("simetra@file+"))).toBe(true)
    expect(entries.filter((e) => /^simetra@\d/.test(e))).toEqual([])
  })

  it("init links through node_modules, not the .pnpm store", async () => {
    await exec(join(consumer, "node_modules/.bin/simetra"), ["init"], {
      cwd: consumer,
    })
    const link = join(consumer, ".claude/skills/simetra-metadata")
    expect(await readlink(link)).toBe(skillTarget("simetra-metadata"))
    await expect(readFile(join(link, "SKILL.md"), "utf8")).resolves.toContain(
      "name: simetra-metadata"
    )
  })

  it("the configured MCP server starts", async () => {
    expect(await configuredServerTools(consumer)).toContain("compile")
  })
})
