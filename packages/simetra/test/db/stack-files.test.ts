import {
  type ChildProcess,
  spawn,
  type SpawnOptions,
  spawnSync,
} from "node:child_process"
import { createHmac, createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { fileURLToPath } from "node:url"
import { readProjectFile } from "simetra/compiler"
import {
  PLATFORM_LOGIN_ROLES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { postgresStack } from "../../../../scripts/db-stack-index.mjs"
import {
  assertServerVersion,
  betterAuthCommand,
  imageTagVersion,
  passwordMatches,
  postgresLockFile,
  postgresLockPath,
  POSTGRES_PSQL_ARGS,
  runChild,
  scramKeys,
  STACK_LOCK_ENV,
  STACK_REFUSAL,
  stackFilesHash,
  stackUrl,
  startPostgres,
  stopPostgres,
  withStackLock,
} from "../../../../scripts/db-stack.mjs"
import { SIGNALS_JWKS_PATH } from "simetra/server/signals"
import {
  centrifugoConfig,
  centrifugoConfigRefusals,
} from "../../../designer/src/tools/signals-config"
import { testStack } from "./profile"
import { centrifugoImage } from "./signal-stand"
import { lockPath } from "./stack-guard"

// Файли стека перевіряються як текст: межі безпеки (лише 127.0.0.1, піни
// образів, жодних секретів у конфігах) ламаються правкою файла, а не коду
const dockerDir = (name: string): string =>
  fileURLToPath(new URL(`../../../../docker/${name}/`, import.meta.url))
const STACK_DIR = dockerDir("postgres-stack")
// Dockerfile образу Postgres: стадія `profile` — образ, який публікують,
// `stack` — поверх неї для стека монорепо
const IMAGE_DIR = dockerDir("postgres")
const DOCKER_DIR = dockerDir(".")
const read = (name: string, dir = STACK_DIR): string =>
  readFileSync(join(dir, name), "utf8")

/**
 * Стадії Dockerfile за іменем `AS`, у порядку файла: образ `FROM` і рядки від
 * свого `FROM` до наступного. `FROM` без `AS` — помилка, а не безіменна стадія:
 * перевірки мітки й тегу шукають рядки в межах названої стадії.
 */
function dockerStages(
  text: string
): Map<string, { from: string; body: string }> {
  const stages = new Map<string, { from: string; body: string }>()
  const froms = [...text.matchAll(/^FROM\s+(.*)$/gm)]
  froms.forEach((m, i) => {
    const head = /^(\S+)\s+AS\s+(\S+)\s*$/i.exec(m[1]!)
    if (head === null)
      throw new Error(`Dockerfile: name every stage, got: ${m[0]}`)
    const end = froms[i + 1]?.index ?? text.length
    stages.set(head[2]!, { from: head[1]!, body: text.slice(m.index, end) })
  })
  return stages
}
const stage = (name: string): { from: string; body: string } => {
  const found = dockerStages(read("Dockerfile", IMAGE_DIR)).get(name)
  if (found === undefined) throw new Error(`Dockerfile: no stage ${name}`)
  return found
}

// Стек один; перевірки йдуть по переліку, щоб новий стек (теку в `docker/`)
// підключати рядком, а не копіюванням тестів
const STACKS = [
  {
    title: "postgres stack",
    dir: STACK_DIR,
    project: "simetra-pg",
  },
] as const

/**
 * Рядки-елементи списків `ports:` у compose-файлі, без лапок. Розбір по рядках
 * знає лише блочний список під голим `ports:`; будь-яку іншу форму ключа
 * (потоковий список, коментар, лапки) він відкидає, а не пропускає мовчки.
 */
function publishedPorts(compose: string): string[] {
  const ports: string[] = []
  let listIndent: number | undefined
  for (const line of compose.split(/\r?\n/)) {
    if (/^\s*["']?ports["']?\s*:/.test(line)) {
      const key = /^(\s*)ports:$/.exec(line)
      if (key === null)
        throw new Error(
          `compose.yaml: write ports as a bare "ports:" block list, got: ${line.trim()}`
        )
      listIndent = key[1]!.length
      continue
    }
    if (listIndent === undefined) continue
    const item = /^(\s*)-\s*(.+?)\s*$/.exec(line)
    if (item !== null && item[1]!.length > listIndent) {
      ports.push(item[2]!.replace(/^["']|["']$/g, ""))
      continue
    }
    if (line.trim() !== "" && !line.trim().startsWith("#"))
      listIndent = undefined
  }
  return ports
}

/**
 * Блоки сервісів секції `services:` за іменем: рядки від `  <name>:` до
 * наступного сервісу. Ключ поза блоком сервісу (верхній рівень, `volumes:`)
 * до жодного блоку не потрапляє.
 */
function serviceBlocks(compose: string): Map<string, string> {
  const section = /^services:\n((?: {2}.*\n| *#.*\n|\s*\n)*)/m.exec(
    compose
  )?.[1]
  if (section === undefined) throw new Error("compose.yaml: no services:")
  const blocks = new Map<string, string>()
  for (const m of section.matchAll(
    /^ {2}([\w-]+):\n((?: {4}.*\n| *#.*\n|\s*\n)*)/gm
  ))
    blocks.set(m[1]!, m[2]!)
  return blocks
}

/** Значення ключа `network_mode` у тексті, у будь-якому записі ключа. */
const networkModes = (text: string): string[] =>
  [
    ...text.matchAll(
      /^\s*["']?network_mode["']?\s*:\s*["']?([^"'\s#]*)["']?\s*(?:#.*)?$/gm
    ),
  ].map((m) => m[1]!)

describe.each(STACKS)("compose.yaml of the $title", ({ dir, project }) => {
  const compose = read("compose.yaml", dir)
  const services = serviceBlocks(compose)

  it("names the compose project", () => {
    expect(compose).toMatch(new RegExp(`^name: ${project}$`, "m"))
  })

  // Голий `docker compose` без змінних — стек 1: типові значення інтерполяції
  // мусять збігатися з ідентичністю стека 1 модуля індексу
  it("the interpolation defaults are the identity of stack 1", () => {
    const fallback = (name: string): number =>
      Number(new RegExp(`\\$\\{${name}:-(\\d+)\\}`).exec(compose)?.[1])
    const stack = postgresStack(1)
    expect(fallback("SIMETRA_PG_PORT")).toBe(stack.pgPort)
    expect(fallback("SIMETRA_GARAGE_S3_PORT")).toBe(stack.garageS3Port)
    expect(fallback("SIMETRA_GARAGE_ADMIN_PORT")).toBe(stack.garageAdminPort)
    expect(fallback("SIMETRA_STACK")).toBe(stack.index)
  })

  it("publishes every port on 127.0.0.1 only and never the Garage RPC port", () => {
    const ports = publishedPorts(compose)
    // Порожній перелік пройшов би цикл нижче без жодної перевірки
    expect(ports.length > 0).toBe(true)
    // Хост-порт — літерал або інтерполяція `${ЗМІННА:-порт стека 1}`: скрипт
    // стека передає порти стека N змінними (Р-POOL-3)
    for (const port of ports)
      expect(port).toMatch(/^127\.0\.0\.1:(\d+|\$\{[A-Z0-9_]+:-\d+\}):\d+$/)
    expect(ports.some((p) => /:3901(:|$)/.test(p))).toBe(false)
  })

  // Centrifugo у стеку немає (стенди доставки й demo беруть власний
  // контейнер, `docker/centrifugo-image.txt`); мережа хоста стеку не потрібна:
  // його сервіси публікують порти Docker-ом на 127.0.0.1
  it("has no centrifugo service and no network_mode", () => {
    expect(services.has("centrifugo")).toBe(false)
    for (const [name, block] of services)
      expect(networkModes(block), name).toEqual([])
    // Ключ поза блоками сервісів теж не проходить
    expect(networkModes(compose)).toEqual([])
    expect(compose).not.toMatch(/centrifugo/i)
  })
})

// Єдине місце піну образу Centrifugo — `docker/centrifugo-image.txt`: його
// читають стенд DB-тестів і стенд demo та e2e; у стеках образу немає
describe("the Centrifugo image pin", () => {
  const PIN_FILE = join(DOCKER_DIR, "centrifugo-image.txt")

  const filesUnder = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]
    )

  it("is one reference with tag and digest", () => {
    expect(readFileSync(PIN_FILE, "utf8")).toMatch(
      /^centrifugo\/centrifugo:v[\d.]+@sha256:[0-9a-f]{64}\n$/
    )
  })

  it("is the only place in docker/ that names a Centrifugo image", () => {
    const named = filesUnder(DOCKER_DIR)
      .filter((file) => file !== PIN_FILE)
      .filter((file) =>
        /centrifugo\/centrifugo|image:\s*centrifugo/i.test(
          readFileSync(file, "utf8")
        )
      )
    expect(named).toEqual([])
  })

  it("is what the stand of the DB tests starts", () => {
    expect(centrifugoImage()).toBe(readFileSync(PIN_FILE, "utf8").trim())
  })
})

describe("images of the postgres stack", () => {
  // Свій образ (`simetra-pg/…`) збирається з Dockerfile; пін має його `FROM`.
  // `FROM` попередньої стадії — не образ третьої сторони: пінувати нічого.
  // Розбір — у тілі тесту: зламаний Dockerfile дає червоний тест, а не
  // помилку завантаження файла
  const stages = () => [...dockerStages(read("Dockerfile", IMAGE_DIR))]

  it("pins every third-party image by tag and digest", () => {
    const named = stages()
    const thirdParty = [
      ...[...read("compose.yaml").matchAll(/^\s*image:\s*(\S+)/gm)]
        .map((m) => m[1]!)
        .filter((image) => !image.startsWith("simetra-pg/")),
      ...named
        .filter(
          ([, { from }], i) =>
            !named.slice(0, i).some(([name]) => name === from)
        )
        .map(([, { from }]) => from),
    ]
    expect(thirdParty.length).toBeGreaterThan(0)
    for (const image of thirdParty) {
      expect(image).toMatch(/^[^:@\s]+:[^:@\s]+@sha256:[0-9a-f]{64}$/)
      expect(image).not.toMatch(/:latest@/)
    }
  })

  it("has the stages profile, then stack on top of profile", () => {
    expect(stages().map(([name]) => name)).toEqual(["profile", "stack"])
    expect(stage("profile").from).toMatch(/^postgres:\S+@sha256:[0-9a-f]{64}$/)
    expect(stage("stack").from).toBe("profile")
  })

  it("no Dockerfile is left in the stack directory", () => {
    expect(existsSync(join(STACK_DIR, "Dockerfile"))).toBe(false)
  })
})

describe("the postgres image version", () => {
  const dockerfile = read("Dockerfile", IMAGE_DIR)
  const fromTag = (): string | undefined =>
    /^postgres:(\d+\.\d+)-/.exec(stage("profile").from)?.[1]

  it("the tag of the stack image is the version of the base image", () => {
    expect(fromTag()).toBeDefined()
    expect(imageTagVersion()).toBe(fromTag())
  })

  // Тег опублікованого образу `<pg>-<n>` — один рядок стадії `profile`:
  // workflow публікації читає його звідти, `<pg>` — версія сервера з `FROM`
  it("the profile stage names the image tag <pg>-<n> once, with the version of FROM", () => {
    const VERSION = /^LABEL org\.opencontainers\.image\.version=(\S+)$/gm
    expect([...dockerfile.matchAll(VERSION)]).toHaveLength(1)
    const tag = [...stage("profile").body.matchAll(VERSION)][0]?.[1]
    expect(tag, "tag line in the profile stage").toBeDefined()
    const parts = /^(\d+\.\d+)-([1-9]\d*)$/.exec(tag!)
    expect(parts, tag).not.toBeNull()
    expect(parts![1]).toBe(fromTag())
  })

  it("every apt package is installed with an explicit version", () => {
    // Усі токени кожного `apt-get install`, не лише `postgresql-*`: прапорці
    // (`-y`, `--no-…`) пропускаються, решта — пакети
    const installs = dockerfile
      .replace(/\\\n/g, " ")
      .split(/&&|\|\||;|\n/)
      .map((part) => /apt-get install\s(.*)$/.exec(part.trim())?.[1])
      .filter((args): args is string => args !== undefined)
    expect(installs.length).toBeGreaterThan(0)
    const packages = installs.flatMap((args) =>
      args
        .split(/\s+/)
        .filter((token) => token !== "" && !token.startsWith("-"))
        .map((token) => token.split("=") as [string, string?])
    )
    expect(packages.map(([name]) => name)).toEqual([
      "ca-certificates",
      "postgresql-17-plpgsql-check",
      "postgresql-17-pgtap",
    ])
    // Єдиний виняток, іменований: `ca-certificates` лише дає довіру TLS під час
    // збірки й не впливає на версію сервера чи розширень. Його пін живе тільки
    // в trixie-security і зникає з індексу після наступного оновлення безпеки,
    // що зламало б збірку. Решта пакетів мають версію
    const UNPINNED = "ca-certificates"
    for (const [name, version] of packages) {
      if (name === UNPINNED) {
        expect(version, name).toBeUndefined()
        continue
      }
      expect(version, name).toMatch(/^\d[\w.+~-]*$/)
    }
  })

  // pgTAP потрібен лише тестам монорепо: в опублікований образ він не йде
  it("installs plpgsql_check in profile and pgTAP only in stack", () => {
    expect(stage("profile").body).toMatch(/^\s+postgresql-17-plpgsql-check=/m)
    expect(stage("profile").body).not.toMatch(/pgtap/)
    expect(stage("stack").body).toMatch(/^\s+postgresql-17-pgtap=/m)
  })

  it("does not install the server package: it comes from the base image", () => {
    expect(dockerfile).not.toMatch(/^\s+postgresql-17(=|\s|\\|$)/m)
  })
})

const STACK_HOST_ORIGIN = "http://127.0.0.1:3000"
const STACK_PROJECT_NAME = (
  JSON.parse(read("project/project.meta.json")) as { name: string }
).name

// Конфіг Centrifugo стендів (demo, e2e) — вихід генератора з адресами host-а
// (`docs/architecture/realtime.md` «Простори Centrifugo», профіль §10.1): host
// `pnpm demo` на 127.0.0.1:3000 дає і JWKS, і origin; ім'я проєкту (аудиторія
// токена) — файл проєкту стека. Файла конфігу в стеку немає
describe("the Centrifugo config of the stands", () => {
  const config: unknown = centrifugoConfig({
    projectName: STACK_PROJECT_NAME,
    origin: STACK_HOST_ORIGIN,
    issuer: STACK_HOST_ORIGIN,
    jwksUrl: `${STACK_HOST_ORIGIN}${SIGNALS_JWKS_PATH}`,
  })

  function keys(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap(keys)
    if (value === null || typeof value !== "object") return []
    return Object.entries(value).flatMap(([k, v]) => [k, ...keys(v)])
  }

  it("has no insecure, admin or anonymous options and no allow_*_for_*", () => {
    const all = keys(config)
    expect(all).not.toContain("insecure")
    expect(all).not.toContain("admin")
    expect(all).not.toContain("allow_anonymous_connect_without_token")
    expect(all.filter((k) => /^allow_.+_for_/.test(k))).toEqual([])
  })

  it("disables the HTTP API", () => {
    expect(config).toMatchObject({ http_api: { disabled: true } })
  })

  it("passes its own refusals", () => {
    expect(centrifugoConfigRefusals(config)).toEqual([])
  })

  // Межа відкликання (реалтайм «Токени») не залежить від типового значення
  // образу: такт присутності й затримки закриття підписки та з'єднання — у
  // конфігу
  it("pins the revocation bound: the presence tick and the expiry close delays", () => {
    expect(config).toMatchObject({
      client: {
        presence_update_interval: "5s",
        expired_sub_close_delay: "25s",
        expired_close_delay: "25s",
      },
    })
  })

  it("holds no login password", () => {
    const text = JSON.stringify(config)
    for (const password of Object.values(loginSecrets))
      expect(text).not.toContain(password)
  })

  it("enables the health endpoint", () => {
    expect(config).toMatchObject({ health: { enabled: true } })
  })

  it.each(["simetra", "simetra-rights", "simetra-user"])(
    "namespace %s keeps history and forces recovery",
    (name) => {
      const { namespaces } = (
        config as { channel: { namespaces: Record<string, unknown>[] } }
      ).channel
      const ns = namespaces.find((n) => n.name === name)
      expect(ns).toMatchObject({
        history_ttl: expect.any(String),
        force_recovery: true,
      })
      expect(ns?.history_size).toBeGreaterThan(0)
    }
  )
})

// Конфіг Garage — inline `configs:` у compose.yaml, не файл: bind-монтування
// несло б у контейнер шлях checkout-а (Р-POOL-4)
describe("inline Garage config of the postgres stack", () => {
  const compose = read("compose.yaml")
  const config =
    /^ {2}garage-config:\n {4}content: \|\n((?: {6}.*\n|\n)*)/m.exec(
      compose
    )?.[1]

  it("exists, and no garage.toml file is left in the stack directory", () => {
    expect(config).toContain("replication_factor = 1")
    expect(existsSync(join(STACK_DIR, "garage.toml"))).toBe(false)
    expect(serviceBlocks(compose).get("garage")).toMatch(
      /^ {6}- source: garage-config\n {8}target: \/etc\/garage\.toml$/m
    )
  })

  it("holds no secrets: they come from dev-secrets.env", () => {
    expect(config).not.toMatch(/^\s*rpc_secret\s*=/m)
    expect(config).not.toMatch(/^\s*admin_token\s*=/m)
  })

  // Compose інтерполює `$` у content; без нього жодної підстановки не буде
  it("has no $ that compose would interpolate", () => {
    expect(config).not.toContain("$")
  })

  it("garage mounts no bind volume", () => {
    expect(serviceBlocks(compose).get("garage")).not.toMatch(/^ {6}- \.\//m)
  })
})

describe("Simetra identity of the postgres stack", () => {
  const script = readFileSync(
    fileURLToPath(new URL("../../../../scripts/db-stack.mjs", import.meta.url)),
    "utf8"
  )
  const secretNames = [
    "SIMETRA_OWNER_DEV_PASSWORD",
    "SIMETRA_RUNTIME_DEV_PASSWORD",
    "SIMETRA_AUTH_DEV_PASSWORD",
    "SIMETRA_SIGNALS_DEV_PASSWORD",
  ]

  // `db:pg:start` кличе `simetra roles` з цією текою: файл, який читач проєкту
  // не приймає, зупинив би підйом стека
  it("the stack project file is one that simetra roles accepts", () => {
    const { project, diagnostics } = readProjectFile(
      read("project/project.meta.json")
    )
    expect(diagnostics).toEqual([])
    expect(project?.name).toBe("simetra-dev")
  })

  it("login-secrets.env holds a password for each login role", () => {
    const secrets = read("login-secrets.env")
    for (const name of secretNames)
      expect(secrets).toMatch(new RegExp(`^${name}=\\S+$`, "m"))
  })

  // Усе з `env_file` потрапляє в середовище контейнера
  it("dev-secrets.env holds no login password and compose reads only GARAGE_ keys", () => {
    const garage = read("dev-secrets.env")
    for (const name of secretNames) expect(garage).not.toContain(name)
    const files = [
      ...read("compose.yaml").matchAll(/^\s*env_file:\s*(\S+)\s*$/gm),
    ].map((m) => m[1]!)
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      expect(file).not.toContain("login-secrets")
      const keys = [...read(file).matchAll(/^([A-Z0-9_]+)=/gm)].map(
        (m) => m[1]!
      )
      expect(keys.length).toBeGreaterThan(0)
      for (const key of keys) expect(key).toMatch(/^GARAGE_/)
    }
    expect(read("compose.yaml")).not.toContain("login-secrets")
  })

  // Імена в скрипті без залежностей — літерали; тест тримає їх рівними даним T0
  it("the script names the login roles of the T0 data and a secret for each", () => {
    for (const role of [
      PROVIDER_OWNER_ROLES,
      PROVIDER_LOGIN_ROLES[0],
      PLATFORM_LOGIN_ROLES.runtime,
      PLATFORM_LOGIN_ROLES.signals,
    ])
      expect(script).toContain(`role: "${role}"`)
    for (const name of secretNames) expect(script).toContain(`"${name}"`)
  })

  it("passes passwords through stdin and DSNs through the environment, never argv", () => {
    const secrets = Object.fromEntries(
      [...read("login-secrets.env").matchAll(/^([A-Z0-9_]+)=(\S+)$/gm)].map(
        (m) => [m[1]!, m[2]!]
      )
    )
    const passwords = secretNames.map((name) => secrets[name]!)
    expect(passwords).toHaveLength(secretNames.length)
    const step = betterAuthCommand(secrets)
    // argv у `ps`: ні psql, ні дочірній процес Better Auth не несуть паролів чи DSN
    const argvs = [POSTGRES_PSQL_ARGS, step.args]
    for (const argv of argvs)
      for (const arg of argv) {
        for (const password of passwords) expect(arg).not.toContain(password)
        expect(arg).not.toMatch(/PASSWORD|postgresql:\/\/|login-secrets/)
      }
    expect(step.env.SIMETRA_AUTH_URL).toContain(
      secrets.SIMETRA_AUTH_DEV_PASSWORD
    )
    // Міграція йде від ролі `auth`: DSN суперкористувача дочірній процес не дістає
    expect(Object.keys(step.env)).toEqual(["SIMETRA_AUTH_URL"])
    expect(script).toContain("SIMETRA_DATABASE_URL")
  })

  // Стек не несе DSN споживача: Centrifugo в ньому немає, і compose-файл не
  // читає `SIMETRA_SIGNALS_DSN`
  it("the compose file takes no signals DSN from the environment", () => {
    expect(read("compose.yaml")).not.toContain("SIMETRA_SIGNALS_DSN")
  })

  it("no stack file but login-secrets.env holds a login password", () => {
    const passwords = Object.values(loginSecrets)
    for (const { dir } of STACKS)
      for (const file of ["compose.yaml"])
        for (const password of passwords)
          expect(read(file, dir), file).not.toContain(password)
  })
})

describe("withStackLock", () => {
  // Команда стека й DB-прогін мусять брати один замок: інакше `stop` зупинив
  // би стек посеред прогону
  it("the script locks the same file as the guard of the postgres stack", () => {
    expect(postgresLockFile()).toBe(testStack().lockFile)
  })

  let dir: string
  let lock: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "simetra-stack-lock-"))
    lock = join(dir, "stack.lock")
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("runs fn under a free lock in the guard's format and removes it after", async () => {
    let content = ""
    await withStackLock(lock, async () => {
      content = readFileSync(lock, "utf8")
    })
    expect(content.split("\n").slice(0, 2)).toEqual([
      String(process.pid),
      process.cwd(),
    ])
    expect(existsSync(lock)).toBe(false)
  })

  it("refuses a lock of a live foreign pid without calling fn", async () => {
    // Батько процесу тесту живий весь час тесту
    const holder = `${process.ppid}\n/elsewhere\n2026-01-01T00:00:00.000Z\n`
    writeFileSync(lock, holder)
    const fn = vi.fn(async () => {})
    await expect(withStackLock(lock, fn)).rejects.toThrow(
      `postgres stack is in use by PID ${process.ppid}`
    )
    expect(fn).not.toHaveBeenCalled()
    expect(readFileSync(lock, "utf8")).toBe(holder)
  })

  it("takes over a lock of a dead pid", async () => {
    // pid процесу, що вже завершився: такого живого процесу немає
    const dead = spawnSync(process.execPath, ["-e", ""]).pid
    writeFileSync(lock, `${dead}\n/elsewhere\n2026-01-01T00:00:00.000Z\n`)
    const fn = vi.fn(async () => {})
    await withStackLock(lock, fn)
    expect(fn).toHaveBeenCalledOnce()
    expect(existsSync(lock)).toBe(false)
  })

  it("removes the lock when fn throws", async () => {
    await expect(
      withStackLock(lock, async () => {
        throw new Error("boom")
      })
    ).rejects.toThrow("boom")
    expect(existsSync(lock)).toBe(false)
  })
})

const SCRIPT_URL = new URL("../../../../scripts/db-stack.mjs", import.meta.url)

describe("stack-files hash wiring of the postgres stack", () => {
  /** Блок сервісу в compose.yaml: рядки від `  <name>:` до наступного сервісу. */
  const serviceBlock = (name: string): string => {
    const block = serviceBlocks(read("compose.yaml")).get(name)
    expect(block, name).toBeDefined()
    return block!
  }

  // Мітка лише в стадії `stack`, після її останнього `RUN`: в опублікований
  // образ `profile` вона не потрапляє, а інший хеш не скидає кеш шару pgTAP
  it("the stack stage labels the image with the build argument, after its last RUN", () => {
    const { body } = stage("stack")
    const arg = body.indexOf("\nARG SIMETRA_STACK_FILES_HASH\n")
    const label = body.indexOf(
      "\nLABEL simetra.stack-files-hash=$SIMETRA_STACK_FILES_HASH\n"
    )
    const lastRun = Math.max(
      ...[...body.matchAll(/^RUN\s/gm)].map((m) => m.index)
    )
    expect(lastRun).toBeGreaterThan(-1)
    expect(arg).toBeGreaterThan(lastRun)
    expect(label).toBeGreaterThan(arg)
    expect(stage("profile").body).not.toMatch(/SIMETRA_STACK_FILES_HASH/)
  })

  it("compose builds postgres from the stack stage of docker/postgres", () => {
    expect(serviceBlock("postgres")).toMatch(
      /^ {4}build:\n {6}context: \.\.\/postgres\n {6}target: stack\n/m
    )
  })

  it("compose passes the hash as the build argument of postgres", () => {
    expect(serviceBlock("postgres")).toMatch(
      /^ {6}args:\n {8}SIMETRA_STACK_FILES_HASH: \$\{SIMETRA_STACK_FILES_HASH:-\}$/m
    )
  })

  describe("the files hash", () => {
    /** Копія `docker/` у тимчасовому корені: тестовий корінь з обома каталогами. */
    const withCopy = (fn: (root: string) => void): void => {
      const root = mkdtempSync(join(tmpdir(), "simetra-docker-copy-"))
      try {
        cpSync(DOCKER_DIR, root, { recursive: true })
        fn(root)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }

    it("is the same for a copy of docker/", () => {
      withCopy((root) => {
        expect(stackFilesHash(root)).toBe(stackFilesHash())
      })
    })

    it("changes with docker/postgres/Dockerfile", () => {
      withCopy((root) => {
        writeFileSync(
          join(root, "postgres/Dockerfile"),
          `${read("Dockerfile", IMAGE_DIR)}# changed\n`
        )
        expect(stackFilesHash(root)).not.toBe(stackFilesHash())
      })
    })

    it("changes with a file of docker/postgres-stack", () => {
      withCopy((root) => {
        writeFileSync(
          join(root, "postgres-stack/dev-environment.sql"),
          `${read("dev-environment.sql")}-- changed\n`
        )
        expect(stackFilesHash(root)).not.toBe(stackFilesHash())
      })
    })

    // Шляхи з префіксом каталогу: той самий файл в іншому каталозі — інший стек
    it("changes when a file moves between docker/postgres and docker/postgres-stack", () => {
      withCopy((root) => {
        renameSync(
          join(root, "postgres/Dockerfile"),
          join(root, "postgres-stack/Dockerfile")
        )
        expect(stackFilesHash(root)).not.toBe(stackFilesHash())
      })
    })

    // Той самий файл в одному чи в другому каталозі: порядок файлів однаковий,
    // тож різницю дає лише префікс каталогу в хешованому шляху
    it("differs for the same lone file under docker/postgres and under docker/postgres-stack", () => {
      const roots = ["postgres", "postgres-stack"].map((dir) => {
        const root = mkdtempSync(join(tmpdir(), "simetra-docker-prefix-"))
        mkdirSync(join(root, "postgres"))
        mkdirSync(join(root, "postgres-stack"))
        writeFileSync(join(root, dir, "Dockerfile"), "FROM scratch AS x\n")
        return root
      })
      try {
        expect(stackFilesHash(roots[0])).not.toBe(stackFilesHash(roots[1]))
      } finally {
        for (const root of roots) rmSync(root, { recursive: true, force: true })
      }
    })

    // Ширше не можна: пін образу в `docker/` міняв би мітку всіх стеків
    it("does not change with a file of docker/ outside the two directories", () => {
      withCopy((root) => {
        writeFileSync(join(root, "postgres-image.txt"), "changed\n")
        mkdirSync(join(root, "other"))
        writeFileSync(join(root, "other/file"), "changed\n")
        expect(stackFilesHash(root)).toBe(stackFilesHash())
      })
    })
  })

  it.each(["garage"])(
    "compose labels the %s container with the hash",
    (name) => {
      expect(serviceBlock(name)).toMatch(
        /^ {4}labels:\n(?: {6}#.*\n)* {6}simetra\.stack-files-hash: \$\{SIMETRA_STACK_FILES_HASH:-\}$/m
      )
    }
  )

  // Мітку має кожен сервіс: образ postgres — зі збірки, решта — з compose
  it("every service of compose.yaml is covered", () => {
    // Лише секція `services:`: ключі `volumes:` теж мають відступ у два пробіли
    const section = /^services:\n((?: {2}.*\n|\n)*)/m.exec(
      read("compose.yaml")
    )?.[1]
    expect(section, "compose.yaml has no services: section").toBeDefined()
    const services = [...section!.matchAll(/^ {2}([\w-]+):$/gm)].map(
      (m) => m[1]
    )
    expect(services.sort()).toEqual(["garage", "postgres"])
  })
})

describe("stack by index", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // Хеш не залежить від N: інакше стек N ≥ 2 відмовляв би «файли відрізняються»
  it("the files hash is the same for two stacks", () => {
    vi.stubEnv("SIMETRA_STACK", "1")
    const first = stackFilesHash()
    vi.stubEnv("SIMETRA_STACK", "3")
    expect(stackFilesHash()).toBe(first)
  })

  it("lock, project and url follow SIMETRA_STACK", () => {
    vi.stubEnv("SIMETRA_STACK", "2")
    expect(postgresLockPath()).toBe("/tmp/simetra-db-stack-postgres-2.lock")
    expect(postgresLockFile()).toBe("simetra-db-stack-postgres-2.lock")
    expect(stackUrl("postgres", "postgres")).toBe(
      "postgresql://postgres:postgres@127.0.0.1:54432/simetra"
    )
  })

  it("an invalid SIMETRA_STACK is an error naming the variable", () => {
    vi.stubEnv("SIMETRA_STACK", "10")
    expect(() => postgresLockPath()).toThrow(/SIMETRA_STACK/)
  })
})

describe("stack lock path", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // Сесії з різним TMPDIR інакше брали б різні файли й не виключали б одна одну
  // Шлях скрипту має бути від TMPDIR незалежним: виклик — у процесі з іншим TMPDIR
  it("is /tmp/<lockFile> in the script whatever TMPDIR is", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { postgresLockPath } from ${JSON.stringify(SCRIPT_URL.href)}; process.stdout.write(postgresLockPath())`,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: "/var/tmp/some-session" },
      }
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`/tmp/${testStack().lockFile}`)
    expect(postgresLockPath()).toBe(result.stdout)
  })

  it("is /tmp/<lockFile> in the guard whatever TMPDIR is", () => {
    vi.stubEnv("TMPDIR", "/var/tmp/some-session")
    expect(lockPath()).toBe(`/tmp/${testStack().lockFile}`)
  })

  it("withStackLock names the held lock to its children only while fn runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simetra-stack-lock-"))
    try {
      const lock = join(dir, "stack.lock")
      let seen: string | undefined
      await withStackLock(lock, async () => {
        seen = process.env[STACK_LOCK_ENV]
      })
      expect(seen).toBe(lock)
      expect(process.env[STACK_LOCK_ENV]).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("better-auth-cli refuses to run outside the stack lock", () => {
    const env = { ...process.env }
    delete env[STACK_LOCK_ENV]
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL("./better-auth-cli.ts", import.meta.url)),
      ],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        encoding: "utf8",
        env: {
          ...env,
          SIMETRA_AUTH_URL: "postgresql://simetra_auth@127.0.0.1:1/simetra",
        },
      }
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(STACK_LOCK_ENV)
  })
})

/** Дочірній процес вузла, що друкує `ready` і живе, доки його не вб'ють. */
function realChild(
  onTerm: string
): (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess {
  return (_command, _args, options) =>
    spawn(
      process.execPath,
      [
        "-e",
        `process.on("SIGTERM", () => { process.stdout.write("TERM\\n"); ${onTerm} });
         setInterval(() => {}, 1000);
         process.stdout.write("ready\\n")`,
      ],
      options
    )
}

describe("runChild", () => {
  it("starts the child detached, in its own process group", async () => {
    let options: SpawnOptions | undefined
    const code = await runChild("x", [], {}, (command, args, o) => {
      options = o
      return spawn(process.execPath, ["-e", ""], o)
    })
    expect(code).toBe(0)
    expect(options?.detached).toBe(true)
  })

  it("forwards a signal of the script to the child's group exactly once", async () => {
    const signals = new EventEmitter()
    let out = ""
    let ready!: () => void
    const started = new Promise<void>((resolve) => (ready = resolve))
    const done = runChild(
      "x",
      [],
      {
        signals,
        onStdout: (chunk: string) => {
          out += chunk
          if (out.includes("ready")) ready()
        },
      },
      realChild("setTimeout(() => process.exit(0), 200)")
    )
    await started
    signals.emit("SIGTERM", "SIGTERM")
    signals.emit("SIGTERM", "SIGTERM")
    signals.emit("SIGINT", "SIGINT")
    expect(await done).toBe(0)
    expect(out.match(/TERM/g)).toHaveLength(1)
  })

  it("a child that ignores the signal holds the lock until its group is killed after the limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simetra-stack-lock-"))
    try {
      const lock = join(dir, "stack.lock")
      const signals = new EventEmitter()
      let ready!: () => void
      const started = new Promise<void>((resolve) => (ready = resolve))
      let code: number | undefined
      const run = withStackLock(lock, async () => {
        code = await runChild(
          "x",
          [],
          {
            signals,
            killAfterMs: 400,
            onStdout: (chunk: string) => {
              if (chunk.includes("ready")) ready()
            },
          },
          realChild("")
        )
      })
      await started
      const signalled = Date.now()
      signals.emit("SIGTERM", "SIGTERM")
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(existsSync(lock)).toBe(true)
      await run
      expect(Date.now() - signalled).toBeGreaterThanOrEqual(400)
      expect(code).toBe(128 + 9)
      expect(existsSync(lock)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("runChild with a grandchild in the group", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  // Прямий дочірній виходить на сигнал, а нащадок у його групі — ні: замок
  // тримається до SIGKILL групи
  it("keeps the lock until the whole group is gone after a forwarded signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "simetra-stack-lock-"))
    let grandchild = 0
    try {
      const lock = join(dir, "stack.lock")
      const signals = new EventEmitter()
      let ready!: () => void
      const started = new Promise<void>((resolve) => (ready = resolve))
      let code: number | undefined
      const run = withStackLock(lock, async () => {
        code = await runChild(
          "x",
          [],
          {
            signals,
            killAfterMs: 500,
            onStdout: (chunk: string) => {
              const m = /grandchild (\d+)/.exec(chunk)
              if (m !== null) {
                grandchild = Number(m[1])
                ready()
              }
            },
          },
          (_command, _args, options) =>
            spawn(
              process.execPath,
              [
                "-e",
                `const { spawn } = require("node:child_process");
                 const g = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
                 process.on("SIGTERM", () => process.exit(0));
                 setInterval(() => {}, 1000);
                 setTimeout(() => process.stdout.write("grandchild " + g.pid + "\\n"), 100)`,
              ],
              options
            )
        )
      })
      await started
      const signalled = Date.now()
      signals.emit("SIGTERM", "SIGTERM")
      await new Promise((resolve) => setTimeout(resolve, 250))
      expect(alive(grandchild)).toBe(true)
      expect(existsSync(lock)).toBe(true)
      await run
      expect(Date.now() - signalled).toBeGreaterThanOrEqual(500)
      expect(code).toBe(0)
      expect(alive(grandchild)).toBe(false)
      expect(existsSync(lock)).toBe(false)
    } finally {
      if (grandchild > 0) {
        try {
          process.kill(grandchild, "SIGKILL")
        } catch {
          // уже вбито
        }
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("runChild when the group cannot be signalled", () => {
  // EPERM зі слухача сигналу чи таймера SIGKILL не має стати неперехопленим
  // винятком і не тримає замок без кінця
  it("warns and stops waiting instead of throwing", async () => {
    const realKill = process.kill.bind(process)
    const kill = vi
      .spyOn(process, "kill")
      .mockImplementation((pid: number, signal?: string | number) => {
        if (pid < 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" })
        return realKill(pid, signal)
      })
    const warn = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true)
    try {
      const signals = new EventEmitter()
      const child = new EventEmitter() as ChildProcess
      Object.assign(child, { pid: 4242 })
      const done = runChild("x", [], { signals, killAfterMs: 20 }, () => child)
      signals.emit("SIGTERM", "SIGTERM")
      // Таймер SIGKILL спрацьовує, поки дочірній ще живий
      await new Promise((resolve) => setTimeout(resolve, 60))
      child.emit("close", 0, null)
      expect(await done).toBe(0)
      expect(kill).toHaveBeenCalledWith(-4242, "SIGKILL")
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("cannot signal process group 4242 (EPERM)")
      )
    } finally {
      kill.mockRestore()
      warn.mockRestore()
    }
  })
})

describe("runChild when the group survives SIGKILL", () => {
  // Зомбі чи процес у D-стані SIGKILL не бере: очікування порожньої групи
  // має межу, а не тримає замок стека без кінця
  it("warns and settles after the limit instead of waiting forever", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true)
    const warn = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true)
    try {
      const signals = new EventEmitter()
      const child = new EventEmitter() as ChildProcess
      Object.assign(child, { pid: 4243 })
      const done = runChild(
        "x",
        [],
        { signals, killAfterMs: 20, groupGoneAfterKillMs: 100 },
        () => child
      )
      signals.emit("SIGTERM", "SIGTERM")
      child.emit("close", 0, null)
      const started = Date.now()
      expect(await done).toBe(0)
      expect(Date.now() - started).toBeGreaterThanOrEqual(100)
      expect(kill).toHaveBeenCalledWith(-4243, "SIGKILL")
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("process group 4243 survived SIGKILL")
      )
    } finally {
      kill.mockRestore()
      warn.mockRestore()
    }
  })
})

// RFC 7677 §3: користувач `user`, пароль `pencil`
const RFC7677 = {
  salt: "W22ZaJ0SNY7soEsUEjb6gQ==",
  iterations: 4096,
  authMessage:
    "n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0",
  proof: "dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=",
  serverSignature: "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=",
}

const verifierOf = (password: string, salt = RFC7677.salt): string => {
  const keys = scramKeys(password, salt, 4096)
  return `SCRAM-SHA-256$4096:${salt}$${keys.storedKey}:${keys.serverKey}`
}

describe("SCRAM verifier check of a login role's password", () => {
  // Сервер так само перевіряє доказ клієнта: H(proof XOR HMAC(StoredKey, AM)) = StoredKey
  it("derives the keys of the RFC 7677 test vector", () => {
    const { storedKey, serverKey } = scramKeys(
      "pencil",
      RFC7677.salt,
      RFC7677.iterations
    )
    const hmac = (key: string, msg: string): Buffer =>
      createHmac("sha256", Buffer.from(key, "base64")).update(msg).digest()
    const signature = hmac(storedKey, RFC7677.authMessage)
    const proof = Buffer.from(RFC7677.proof, "base64")
    const clientKey = proof.map((b, i) => b ^ signature[i]!)
    expect(createHash("sha256").update(clientKey).digest("base64")).toBe(
      storedKey
    )
    expect(hmac(serverKey, RFC7677.authMessage).toString("base64")).toBe(
      RFC7677.serverSignature
    )
  })

  it.each([
    ["the same password", verifierOf("pencil"), true],
    ["another password", verifierOf("pen"), false],
    ["no password", "", false],
    ["an md5 password", "md5" + "0".repeat(32), false],
    ["a malformed verifier", "SCRAM-SHA-256$x", false],
  ])("%s → %s", (_title, verifier, expected) => {
    expect(passwordMatches(verifier, "pencil")).toBe(expected)
  })
})

type Call = {
  command: string
  args: readonly string[]
  options: SpawnOptions
  input: string
}

type Reply = { code?: number; stdout?: string }

const SERVICES = ["postgres", "garage"] as const
const garageKeyId = /^GARAGE_DEV_KEY_ID=(\S+)$/m.exec(
  read("dev-secrets.env")
)![1]!
const loginSecrets = Object.fromEntries(
  [...read("login-secrets.env").matchAll(/^([A-Z0-9_]+)=(\S+)$/gm)].map((m) => [
    m[1]!,
    m[2]!,
  ])
)

/**
 * Підставний `spawn`: записує виклики й відповідає як стек. `running` — чи є
 * контейнери проєкту; `labels` — мітки контейнерів, типово такі, що збігаються.
 */
function fakeStack(
  o: {
    running?: boolean
    /** `undefined` — мітки немає на контейнері. */
    labels?: Partial<
      Record<(typeof SERVICES)[number], Record<string, string | undefined>>
    >
    verifiers?: Record<string, string>
    /** Що вертає `current_setting('server_version')`; типово версія з тегу. */
    serverVersion?: string
    fail?: (call: Call) => boolean
    /** Справжній дочірній замість підставного для виклику, що підходить. */
    real?: (call: Call) => ChildProcess | undefined
    /** Тека й хеш конфігу, з якими створено контейнери. */
    createdFrom?: { dir: string; configHash: string }
  } = {}
) {
  const calls: Call[] = []
  const reply = (call: Call): Reply => {
    const { args } = call
    if (o.fail?.(call) === true) return { code: 1 }
    if (args.includes("config"))
      return { stdout: SERVICES.map((s) => `${s}\n`).join("") }
    if (args.includes("ps"))
      return { stdout: o.running === true ? "id-1\nid-2\n" : "" }
    if (call.command === "docker" && args[0] === "inspect")
      return {
        stdout: JSON.stringify(
          SERVICES.map((s) => ({
            Config: {
              Labels: {
                "com.docker.compose.service": s,
                "com.docker.compose.config-hash":
                  o.createdFrom?.configHash ?? `${s}-hash`,
                "com.docker.compose.project.working_dir":
                  o.createdFrom?.dir ?? STACK_DIR,
                "simetra.stack-files-hash": stackFilesHash(),
                ...o.labels?.[s],
              },
            },
          }))
        ),
      }
    const api = args.indexOf("json-api")
    if (api >= 0)
      return {
        stdout: JSON.stringify(
          {
            GetClusterStatus: { nodes: [{ id: "n1", role: { zone: "dc1" } }] },
            ListKeys: [{ id: garageKeyId }],
            ListBuckets: [{ globalAliases: ["simetra-dev"] }],
            GetBucketInfo: {
              keys: [
                {
                  accessKeyId: garageKeyId,
                  permissions: { read: true, write: true, owner: true },
                },
              ],
            },
          }[args[api + 1]!]
        ),
      }
    if (call.input.includes("server_version"))
      return { stdout: `${o.serverVersion ?? imageTagVersion()}\n` }
    if (call.input.includes("pg_authid"))
      return {
        stdout: Object.entries(o.verifiers ?? {})
          .map(([role, v]) => `${role}|${v}\n`)
          .join(""),
      }
    return {}
  }
  const spawnFn = (
    command: string,
    args: readonly string[],
    options: SpawnOptions
  ): ChildProcess => {
    const real = o.real?.({ command, args, options, input: "" })
    if (real !== undefined) {
      calls.push({ command, args, options, input: "" })
      return real
    }
    const child = new EventEmitter() as ChildProcess
    const stdio = options.stdio as string[]
    const stdin = new PassThrough()
    const stdout = stdio[1] === "pipe" ? new PassThrough() : null
    Object.assign(child, { pid: 2 ** 22 + 1, stdin, stdout })
    const call: Call = { command, args, options, input: "" }
    calls.push(call)
    stdin.on("data", (chunk: Buffer) => (call.input += chunk.toString()))
    const inputDone =
      stdio[0] === "pipe"
        ? new Promise((resolve) => stdin.on("end", resolve))
        : Promise.resolve()
    void inputDone.then(() => {
      const r = reply(call)
      stdout?.end(r.stdout ?? "")
      setImmediate(() => child.emit("close", r.code ?? 0, null))
    })
    return child
  }
  const ups = () => calls.filter((c) => c.args.includes("up"))
  const psqls = () =>
    calls.filter((c) => c.args.includes("exec") && c.args.includes("psql"))
  return { calls, spawnFn, ups, psqls }
}

const start = (stack: ReturnType<typeof fakeStack>, noBuild = false) =>
  startPostgres({
    spawnFn: stack.spawnFn,
    signals: new EventEmitter(),
    noBuild,
  })

describe("stopPostgres", () => {
  it.each([
    [false, ["down", "--remove-orphans"]],
    [true, ["down", "--volumes", "--remove-orphans"]],
  ])("with volumes=%s runs compose %j", async (volumes, expected) => {
    const stack = fakeStack()
    await stopPostgres({
      spawnFn: stack.spawnFn,
      signals: new EventEmitter(),
      volumes,
    })
    const [down, ...more] = stack.calls.filter((c) => c.args.includes("down"))
    expect(more).toEqual([])
    expect(down!.args.slice(down!.args.indexOf("down"))).toEqual(expected)
  })
})

describe("startPostgres", () => {
  const script = readFileSync(
    fileURLToPath(new URL("../../../../scripts/db-stack.mjs", import.meta.url)),
    "utf8"
  )

  it("db-stack.mjs has no STACK_DIR alias", () => {
    expect(script).not.toMatch(/\bSTACK_DIR\b/)
  })

  it("starts a fresh stack with --build and the stack-files hash as the build argument", async () => {
    const stack = fakeStack()
    await start(stack)
    // Один `up` на весь стек: Centrifugo у ньому немає
    const [up, ...more] = stack.ups()
    expect(more).toEqual([])
    expect(up!.args.slice(up!.args.indexOf("up"))).toEqual([
      "up",
      "-d",
      "--wait",
      "--build",
    ])
    expect(
      (up!.options.env as Record<string, string>).SIMETRA_STACK_FILES_HASH
    ).toBe(stackFilesHash())
  })

  it("starts a fresh stack without --build under --no-build", async () => {
    const stack = fakeStack()
    await start(stack, true)
    const [up] = stack.ups()
    expect(up!.args.slice(up!.args.indexOf("up"))).toEqual([
      "up",
      "-d",
      "--wait",
    ])
  })

  it("passes --no-recreate and no --build on a running stack of this branch", async () => {
    const stack = fakeStack({ running: true })
    await start(stack)
    const [up] = stack.ups()
    expect(up!.args.slice(up!.args.indexOf("up"))).toEqual([
      "up",
      "-d",
      "--wait",
      "--no-recreate",
    ])
    const config = stack.calls.find((c) => c.args.includes("config"))!
    expect(config.args.slice(config.args.indexOf("config"))).toEqual([
      "config",
      "--services",
    ])
  })

  // Хеш конфігу compose містить абсолютний шлях bind-монтувань: ті самі файли
  // з іншого checkout-а не мають давати відмову
  it("accepts a running stack created from the same files in another checkout", async () => {
    const copy = mkdtempSync(join(tmpdir(), "simetra-other-checkout-"))
    try {
      cpSync(DOCKER_DIR, copy, { recursive: true })
      expect(stackFilesHash(copy)).toBe(stackFilesHash())
      const stack = fakeStack({
        running: true,
        createdFrom: {
          dir: join(copy, "postgres-stack"),
          configHash: "hash-of-another-path",
        },
      })
      await start(stack)
      const [up] = stack.ups()
      expect(up!.args).toContain("--no-recreate")
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  })

  it("refuses a running stack created with another inline Garage config, without up", async () => {
    const copy = mkdtempSync(join(tmpdir(), "simetra-other-checkout-"))
    try {
      cpSync(DOCKER_DIR, copy, { recursive: true })
      writeFileSync(
        join(copy, "postgres-stack/compose.yaml"),
        read("compose.yaml").replace(
          "replication_factor = 1",
          "replication_factor = 1\n      # changed"
        )
      )
      const other = stackFilesHash(copy)
      expect(other).not.toBe(stackFilesHash())
      const stack = fakeStack({
        running: true,
        labels: { garage: { "simetra.stack-files-hash": other } },
      })
      await expect(start(stack)).rejects.toMatchObject({
        code: STACK_REFUSAL.differs,
        message: expect.stringContaining("garage: simetra.stack-files-hash"),
      })
      await expect(start(stack)).rejects.toThrow(
        /node scripts\/db-stack\.mjs stop postgres, then pnpm db:pg:start/
      )
      expect(stack.ups()).toEqual([])
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  })

  it.each([
    [
      "a differing stack-files label of postgres",
      { postgres: { "simetra.stack-files-hash": "other" } },
      STACK_REFUSAL.differs,
    ],
    [
      "a missing container",
      { garage: { "com.docker.compose.service": "other" } },
      STACK_REFUSAL.differs,
    ],
    [
      "no stack-files label on any container (built before the label)",
      Object.fromEntries(
        SERVICES.map((s) => [s, { "simetra.stack-files-hash": undefined }])
      ),
      STACK_REFUSAL.unlabelled,
    ],
    [
      "an empty stack-files label of garage",
      { garage: { "simetra.stack-files-hash": "" } },
      STACK_REFUSAL.unlabelled,
    ],
    [
      "one unlabelled container beside a differing one",
      {
        postgres: { "simetra.stack-files-hash": "other" },
        garage: { "simetra.stack-files-hash": undefined },
      },
      STACK_REFUSAL.unlabelled,
    ],
  ])(
    "refuses a running stack with %s, without up",
    async (_title, labels, code) => {
      const stack = fakeStack({ running: true, labels })
      await expect(start(stack)).rejects.toMatchObject({ code })
      expect(stack.ups()).toEqual([])
      expect(stack.psqls()).toEqual([])
    }
  )

  it("accepts a server whose version is the tag of the image", async () => {
    await start(fakeStack({ serverVersion: `${imageTagVersion()} (Debian)` }))
  })

  it.each(["17.11", "", "17.120"])(
    "refuses a server reporting %j instead of the tag version, before any change",
    async (reported) => {
      const stack = fakeStack({ serverVersion: reported })
      await expect(start(stack)).rejects.toMatchObject({
        code: STACK_REFUSAL.serverVersion,
        message: expect.stringContaining(imageTagVersion()),
      })
      expect(stack.calls.some((c) => c.command === process.execPath)).toBe(
        false
      )
      expect(stack.psqls().some((c) => c.input.includes("pg_authid"))).toBe(
        false
      )
    }
  )

  it("assertServerVersion compares the first token only", () => {
    expect(() =>
      assertServerVersion("17.12 (Debian 17.12-1.pgdg13+1)\n", "17.12")
    ).not.toThrow()
    expect(() => assertServerVersion("17.12", "17.11")).toThrow(
      /server_version is 17\.12/
    )
  })

  it("files-hash postgres prints the hash the script builds with and compares", () => {
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL("../../../../scripts/db-stack.mjs", import.meta.url)
        ),
        "files-hash",
        "postgres",
      ],
      { encoding: "utf8" }
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`${stackFilesHash()}\n`)
    expect(stackFilesHash()).toMatch(/^[0-9a-f]{64}$/)
  })

  it("names its database sessions simetra_db_start: node steps by env, psql by exec -e", async () => {
    const stack = fakeStack()
    await start(stack)
    const nodeSteps = stack.calls.filter((c) => c.command === process.execPath)
    // `roles`, міграція Better Auth, повторний `roles`
    expect(nodeSteps).toHaveLength(3)
    for (const step of nodeSteps)
      expect((step.options.env as Record<string, string>).PGAPPNAME).toBe(
        "simetra_db_start"
      )
    expect(stack.psqls().length).toBeGreaterThan(0)
    for (const { args } of stack.psqls()) {
      const exec = args.indexOf("exec")
      expect(args.slice(exec, exec + 5)).toEqual([
        "exec",
        "-T",
        "-e",
        "PGAPPNAME=simetra_db_start",
        "postgres",
      ])
    }
  })

  it("runs roles, then passwords, then Better Auth, then roles again, and terminates its backends last", async () => {
    const stack = fakeStack()
    await start(stack)
    const steps = stack.calls
      .filter(
        (c) =>
          c.args.includes("up") ||
          c.command === process.execPath ||
          c.args.includes("psql")
      )
      .map((c) =>
        c.args.includes("up")
          ? "up"
          : c.args.includes("roles")
            ? "roles"
            : c.command === process.execPath
              ? "better-auth"
              : c.input.includes("server_version")
                ? "server-version"
                : c.input.includes("pg_terminate_backend")
                  ? "terminate"
                  : c.input.includes("ALTER ROLE")
                    ? "passwords"
                    : c.input.includes("pg_authid")
                      ? "verifiers"
                      : "psql"
      )
    expect(steps).toEqual([
      "up",
      "server-version",
      "psql",
      "roles",
      "verifiers",
      "passwords",
      "better-auth",
      "roles",
      "terminate",
    ])
    expect(stack.calls.some((c) => c.args.includes("create"))).toBe(false)
    const terminate = stack.psqls().at(-1)!
    expect(terminate.input).toContain("application_name = 'simetra_db_start'")
    expect(terminate.input).toContain("pg_backend_pid()")
  })

  it("terminates its backends when a step fails, then fails", async () => {
    const stack = fakeStack({ fail: (c) => c.args.includes("roles") })
    await expect(start(stack)).rejects.toThrow()
    expect(stack.psqls().at(-1)!.input).toContain("pg_terminate_backend")
    expect(stack.calls.some((c) => c.input.includes("ALTER ROLE"))).toBe(false)
  })

  it("sets only the passwords that differ from login-secrets.env", async () => {
    const owner = loginSecrets.SIMETRA_OWNER_DEV_PASSWORD!
    const stack = fakeStack({
      verifiers: {
        simetra_owner: verifierOf(owner),
        simetra_runtime: verifierOf("stale"),
        simetra_auth: "",
      },
    })
    await start(stack)
    const alter = stack.calls.find((c) => c.input.includes("ALTER ROLE"))!
    expect(alter.input).not.toContain("ALTER ROLE simetra_owner ")
    expect(alter.input).toContain("ALTER ROLE simetra_runtime ")
    expect(alter.input).toContain("ALTER ROLE simetra_auth ")
  })

  it("sets no password when every one already matches", async () => {
    const stack = fakeStack({
      verifiers: {
        simetra_owner: verifierOf(loginSecrets.SIMETRA_OWNER_DEV_PASSWORD!),
        simetra_runtime: verifierOf(loginSecrets.SIMETRA_RUNTIME_DEV_PASSWORD!),
        simetra_auth: verifierOf(loginSecrets.SIMETRA_AUTH_DEV_PASSWORD!),
        simetra_signals: verifierOf(loginSecrets.SIMETRA_SIGNALS_DEV_PASSWORD!),
      },
    })
    await start(stack)
    expect(stack.calls.some((c) => c.input.includes("ALTER ROLE"))).toBe(false)
  })

  const matching = (stale: string[] = []) =>
    Object.fromEntries(
      [
        ["simetra_owner", "SIMETRA_OWNER_DEV_PASSWORD"],
        ["simetra_runtime", "SIMETRA_RUNTIME_DEV_PASSWORD"],
        ["simetra_auth", "SIMETRA_AUTH_DEV_PASSWORD"],
        ["simetra_signals", "SIMETRA_SIGNALS_DEV_PASSWORD"],
      ].map(([role, secret]) => [
        role!,
        verifierOf(stale.includes(role!) ? "stale" : loginSecrets[secret!]!),
      ])
    )

  // Контейнерів, що несли б пароль `simetra_signals`, стек не має: його зміна
  // лише ставить пароль ролі, а контейнери лишаються
  it("a changed signals password sets the password and touches no container", async () => {
    const stack = fakeStack({
      running: true,
      verifiers: matching(["simetra_signals"]),
    })
    await start(stack)
    expect(stack.ups()).toHaveLength(1)
    expect(stack.ups()[0]!.args).toContain("--no-recreate")
    expect(
      stack.calls.some((c) => c.input.includes("ALTER ROLE simetra_signals "))
    ).toBe(true)
    for (const call of stack.calls)
      expect(call.options.env as Record<string, string>).not.toHaveProperty(
        "SIMETRA_SIGNALS_DSN"
      )
  })

  const isTerminate = (c: Call): boolean =>
    c.args.includes("psql") && c.args.includes("-q")

  // Другий Ctrl-C не має вбити прибирання бекендів
  it("the backend cleanup does not hear the signals of the script", async () => {
    const signals = new EventEmitter()
    let listening: number | undefined
    const stack = fakeStack({
      real: (call) => {
        // Після повернення spawnFn: runChild підписується вже після нього
        if (isTerminate(call))
          setImmediate(() => (listening = signals.listenerCount("SIGINT")))
        return undefined
      },
    })
    await startPostgres({ spawnFn: stack.spawnFn, signals })
    // Лише слухач контексту команди, що записує сигнал
    expect(listening).toBe(1)
  })

  it("the backend cleanup stops a hung psql after its own timeout and warns", async () => {
    const warn = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true)
    try {
      const stack = fakeStack({
        real: (call) =>
          isTerminate(call)
            ? spawn(
                process.execPath,
                ["-e", "setInterval(() => {}, 1000)"],
                call.options
              )
            : undefined,
      })
      const began = Date.now()
      await startPostgres({
        spawnFn: stack.spawnFn,
        signals: new EventEmitter(),
        cleanupTimeoutMs: 200,
      })
      expect(Date.now() - began).toBeLessThan(5_000)
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("could not stop the backends")
      )
    } finally {
      warn.mockRestore()
    }
  })

  // argv видно в `ps`: паролі лише в stdin, DSN — лише в середовищі
  it("puts no password and no DSN into any argv", async () => {
    const stack = fakeStack()
    await start(stack)
    const passwords = Object.values(loginSecrets)
    for (const { args } of stack.calls)
      for (const arg of args) {
        for (const password of passwords) expect(arg).not.toContain(password)
        expect(arg).not.toMatch(/postgresql:\/\//)
      }
  })
})
