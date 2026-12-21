import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"

// Воркфлоу публікації образу Postgres — межа довіри ланцюга постачання.
// Конфігурацію (тригер, права, піни, джерело збірки, порядок кроків) звіряє
// розбір YAML; логіку кроків-сторожів (тег, HEAD, index, теги) — справжній
// bash кроку з підставними `curl`, `gh` і `docker`.

const ROOT = resolve(import.meta.dirname, "../../..")
const WORKFLOW = join(ROOT, ".github/workflows/publish-postgres-image.yml")

type Yaml = string | Yaml[] | { [key: string]: Yaml }
type YamlMap = { [key: string]: Yaml }

/**
 * Суворий розбір підмножини YAML, якою написано воркфлоу: відображення,
 * послідовності, `|`-блоки, рядки в лапках і потокові списки `[a, b]`. Будь-яку
 * іншу форму (якорі, теги, потокові відображення, згорнуті блоки, дублікати
 * ключів) відкидає, а не читає неправильно.
 */
function parseYaml(source: string): Yaml {
  const raw = source.split("\n")
  let i = 0
  const indentOf = (line: string) => line.length - line.trimStart().length
  const fail = (why: string): never => {
    throw new Error(`workflow YAML, line ${i + 1}: ${why}`)
  }
  const skip = () => {
    while (
      i < raw.length &&
      (raw[i]!.trim() === "" || raw[i]!.trimStart().startsWith("#"))
    )
      i++
  }
  const scalar = (text: string): Yaml => {
    const v = text.replace(/\s+#.*$/, "").trim()
    if (/^\[.*\]$/.test(v))
      return v
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "")
    if (/^"[^"]*"$/.test(v) || /^'[^']*'$/.test(v)) return v.slice(1, -1)
    if (/^[&*!{[>"'|%@`]/.test(v)) fail(`unsupported value form: ${v}`)
    return v
  }
  const blockScalar = (indent: number): string => {
    const lines: string[] = []
    while (
      i < raw.length &&
      (raw[i]!.trim() === "" || indentOf(raw[i]!) > indent)
    )
      lines.push(raw[i++]!)
    while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop()
    const pad = Math.min(
      ...lines.filter((l) => l.trim() !== "").map((l) => indentOf(l))
    )
    return lines.map((l) => l.slice(pad)).join("\n")
  }
  const node = (): Yaml => {
    skip()
    if (i >= raw.length) return ""
    const indent = indentOf(raw[i]!)
    return raw[i]!.trimStart().startsWith("- ") ? seq(indent) : map(indent)
  }
  const value = (rest: string | undefined, indent: number): Yaml => {
    const v = (rest ?? "").replace(/\s+#.*$/, "").trim()
    if (v === "|") return blockScalar(indent)
    if (v !== "") return scalar(v)
    skip()
    return i < raw.length && indentOf(raw[i]!) > indent ? node() : ""
  }
  const map = (indent: number): YamlMap => {
    const out: YamlMap = {}
    for (;;) {
      skip()
      if (i >= raw.length || indentOf(raw[i]!) < indent) return out
      if (indentOf(raw[i]!) > indent) fail("unexpected indent")
      const m = /^([A-Za-z_][\w.-]*):(?:\s+(.*))?$/.exec(raw[i]!.trim())
      if (m === null) fail(`not a key: ${raw[i]!.trim()}`)
      const key = m![1]!
      if (Object.hasOwn(out, key)) fail(`duplicate key ${key}`)
      i++
      out[key] = value(m![2], indent)
    }
  }
  const seq = (indent: number): Yaml[] => {
    const out: Yaml[] = []
    for (;;) {
      skip()
      if (i >= raw.length || indentOf(raw[i]!) < indent) return out
      const line = raw[i]!
      if (indentOf(line) > indent || !line.trimStart().startsWith("- "))
        fail("expected a list item")
      const rest = line.slice(indent + 2)
      if (/^[A-Za-z_][\w.-]*:(\s|$)/.test(rest)) {
        // Елемент-відображення: його перший ключ стоїть на відступі `- `
        raw[i] = " ".repeat(indent + 2) + rest
        out.push(map(indent + 2))
      } else {
        i++
        out.push(scalar(rest))
      }
    }
  }
  const doc = map(0)
  skip()
  if (i < raw.length) fail("trailing content")
  return doc
}

function asMap(node: Yaml | undefined, what: string): YamlMap {
  if (node === undefined || typeof node === "string" || Array.isArray(node))
    throw new Error(`${what} is not a mapping`)
  return node
}
function asList(node: Yaml | undefined, what: string): Yaml[] {
  if (!Array.isArray(node)) throw new Error(`${what} is not a list`)
  return node
}
function asText(node: Yaml | undefined, what: string): string {
  if (typeof node !== "string") throw new Error(`${what} is not a string`)
  return node
}

const workflow = (): YamlMap =>
  asMap(parseYaml(readFileSync(WORKFLOW, "utf8")), "workflow")
const jobs = (): YamlMap => asMap(workflow().jobs, "jobs")
const job = (name: string): YamlMap => asMap(jobs()[name], `job ${name}`)
const steps = (jobName: string): YamlMap[] =>
  asList(job(jobName).steps, `steps of ${jobName}`).map((s, k) =>
    asMap(s, `step ${k} of ${jobName}`)
  )
const allSteps = (): YamlMap[] => Object.keys(jobs()).flatMap(steps)
const usesOf = (step: YamlMap): string =>
  typeof step.uses === "string" ? step.uses : ""
const withOf = (step: YamlMap): YamlMap =>
  step.with === undefined ? {} : asMap(step.with, "with")
const envOf = (step: YamlMap): YamlMap =>
  step.env === undefined ? {} : asMap(step.env, "env")

/** Крок за назвою; рівно один у job-і. */
function namedStep(jobName: string, name: string): YamlMap {
  const found = steps(jobName).filter((s) => s.name === name)
  expect(found, `${jobName}: one step "${name}"`).toHaveLength(1)
  return found[0]!
}
/** Крок за дією (`owner/repo@`); рівно один у job-і. */
function actionStep(jobName: string, action: string): YamlMap {
  const found = steps(jobName).filter((s) => usesOf(s).startsWith(`${action}@`))
  expect(found, `${jobName}: one step uses ${action}`).toHaveLength(1)
  return found[0]!
}

const PLATFORM_JOBS = [
  { name: "build-amd64", platform: "linux/amd64", runner: "ubuntu-latest" },
  { name: "build-arm64", platform: "linux/arm64", runner: "ubuntu-24.04-arm" },
] as const
const PUBLISH = "publish"
const OWNER_ON_MAIN =
  "github.ref == 'refs/heads/main' && github.triggering_actor == github.repository_owner"

describe("the trigger and the publisher", () => {
  it("runs only on a manual dispatch", () => {
    const on = asMap(workflow().on, "on")
    expect(Object.keys(on)).toEqual(["workflow_dispatch"])
    // Без входів: запуск нічого не параметризує
    expect(on.workflow_dispatch).toBe("")
  })

  // `triggering_actor` — той, хто запустив саме цей прогін, і для повтору
  // теж; `actor` лишився б ініціатором першого прогону
  it("runs every job only from main and only for the repository owner, re-runs included", () => {
    for (const [name, body] of Object.entries(jobs()))
      expect(asMap(body, name).if, name).toBe(OWNER_ON_MAIN)
  })

  it("serialises publications in one fixed concurrency group", () => {
    const concurrency = asMap(workflow().concurrency, "concurrency")
    expect(concurrency).toEqual({
      group: "publish-postgres-image",
      "cancel-in-progress": "false",
    })
  })
})

describe("permissions", () => {
  it("grants only contents: read at the top level", () => {
    expect(workflow().permissions).toEqual({ contents: "read" })
  })

  // Збірка виконує код Dockerfile: OIDC-токен і право атестації має лише
  // job, що не збирає
  it("grants each job exactly its own set of rights", () => {
    expect(Object.keys(jobs()).sort()).toEqual(
      [...PLATFORM_JOBS.map((p) => p.name), PUBLISH].sort()
    )
    for (const { name } of PLATFORM_JOBS)
      expect(job(name).permissions, name).toEqual({
        contents: "read",
        packages: "write",
      })
    expect(job(PUBLISH).permissions).toEqual({
      contents: "read",
      packages: "write",
      "id-token": "write",
      attestations: "write",
    })
  })
})

describe("immutable references", () => {
  it("pins every third-party action by a commit SHA", () => {
    const uses = allSteps()
      .map(usesOf)
      .filter((u) => u !== "")
    expect(uses.length).toBeGreaterThan(0)
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
  })

  // Кожна платформа — на своєму раннері, без емуляції
  it("builds each platform natively, without QEMU", () => {
    for (const u of allSteps().map(usesOf)) expect(u).not.toMatch(/qemu/i)
    for (const { name, runner } of PLATFORM_JOBS)
      expect(job(name)["runs-on"], name).toBe(runner)
  })

  it("pins the buildx client and the BuildKit image wherever buildx runs", () => {
    for (const name of Object.keys(jobs())) {
      const list = steps(name)
      const setup = list.findIndex((s) =>
        usesOf(s).startsWith("docker/setup-buildx-action@")
      )
      const firstUse = list.findIndex(
        (s) =>
          usesOf(s).startsWith("docker/build-push-action@") ||
          (typeof s.run === "string" && s.run.includes("docker buildx"))
      )
      if (firstUse === -1) continue
      expect(setup, `${name}: setup-buildx before buildx`).toBeGreaterThan(-1)
      expect(setup).toBeLessThan(firstUse)
      const opts = withOf(list[setup]!)
      expect(opts.version, name).toMatch(/^v\d+\.\d+\.\d+$/)
      expect(opts["driver-opts"], name).toMatch(
        /^image=moby\/buildkit:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/
      )
    }
  })
})

describe("the build source", () => {
  it("builds the profile stage of docker/postgres from the dispatched commit", () => {
    for (const { name, platform } of PLATFORM_JOBS) {
      const checkout = withOf(actionStep(name, "actions/checkout"))
      expect(checkout.ref, name).toBe("${{ github.sha }}")
      expect(checkout["persist-credentials"], name).toBe("false")
      const build = withOf(actionStep(name, "docker/build-push-action"))
      expect(build.context, name).toBe("docker/postgres")
      expect(build.file, name).toBe("docker/postgres/Dockerfile")
      expect(build.target, name).toBe("profile")
      expect(build.platforms, name).toBe(platform)
    }
  })

  // Тег — з того самого коміту, що збирався
  it("reads the tag from the Dockerfile of the dispatched commit", () => {
    const checkout = withOf(actionStep(PUBLISH, "actions/checkout"))
    expect(checkout.ref).toBe("${{ github.sha }}")
    expect(checkout["persist-credentials"]).toBe("false")
    expect(checkout["sparse-checkout"]).toBe("docker/postgres/Dockerfile")
    const read = asText(namedStep(PUBLISH, "Read the image tag").run, "run")
    expect(read).toContain("docker/postgres/Dockerfile")
  })

  it("builds without the GitHub Actions cache", () => {
    for (const { name } of PLATFORM_JOBS) {
      const build = withOf(actionStep(name, "docker/build-push-action"))
      expect(build["no-cache"], name).toBe("true")
      expect(Object.keys(build), name).not.toContain("cache-from")
      expect(Object.keys(build), name).not.toContain("cache-to")
    }
    expect(JSON.stringify(workflow())).not.toContain("type=gha")
  })

  // З provenance чи SBOM push повернув би index з маніфестом атестації
  // замість маніфесту платформи
  it("pushes each platform by digest, without a tag, provenance or SBOM", () => {
    for (const { name } of PLATFORM_JOBS) {
      const step = actionStep(name, "docker/build-push-action")
      const build = withOf(step)
      expect(build.provenance, name).toBe("false")
      expect(build.sbom, name).toBe("false")
      expect(Object.keys(build), name).not.toContain("tags")
      const outputs = asText(build.outputs, "outputs").split(",")
      expect(outputs, name).toContain("type=image")
      expect(outputs, name).toContain("name=${{ env.IMAGE }}")
      expect(outputs, name).toContain("push-by-digest=true")
      expect(outputs, name).toContain("push=true")
      expect(step.id, name).toBe("build")
      expect(asMap(job(name).outputs, "outputs").digest, name).toBe(
        "${{ steps.build.outputs.digest }}"
      )
    }
  })
})

describe("index, attestation and tags", () => {
  it("merges only the two platform digests of this run", () => {
    expect(job(PUBLISH).needs).toEqual(["build-amd64", "build-arm64"])
    expect(envOf(namedStep(PUBLISH, "Create the index"))).toMatchObject({
      AMD64: "${{ needs.build-amd64.outputs.digest }}",
      ARM64: "${{ needs.build-arm64.outputs.digest }}",
    })
    for (const u of allSteps().map(usesOf))
      expect(u).not.toMatch(/download-artifact|cache/)
  })

  it("creates the index once, as a dry run, and never under a tag", () => {
    const creating = allSteps().filter(
      (s) => typeof s.run === "string" && s.run.includes("imagetools create")
    )
    expect(creating).toHaveLength(1)
    const run = asText(creating[0]!.run, "run")
    expect(run).toContain("--dry-run")
    expect(run).not.toMatch(/\s(-t|--tag)\s/)
  })

  // Один дайджест — від відповіді реєстру на push до атестації й тегів
  it("attests and tags the digest the registry returned for the index push", () => {
    const digest = "${{ steps.index.outputs.digest }}"
    expect(namedStep(PUBLISH, "Push the index by digest").id).toBe("index")
    const attest = withOf(
      actionStep(PUBLISH, "actions/attest-build-provenance")
    )
    expect(attest).toEqual({
      "subject-name": "${{ env.IMAGE }}",
      "subject-digest": digest,
      "push-to-registry": "true",
      "create-storage-record": "false",
    })
    expect(envOf(namedStep(PUBLISH, "Tag the attested index")).DIGEST).toBe(
      digest
    )
    expect(envOf(namedStep(PUBLISH, "Summary")).DIGEST).toBe(digest)
  })

  it("checks the tag, pushes, attests and tags in this order", () => {
    const list = steps(PUBLISH)
    const at = (pick: (s: YamlMap) => boolean, what: string) => {
      const k = list.findIndex(pick)
      expect(k, what).toBeGreaterThan(-1)
      return k
    }
    const order = [
      at((s) => s.name === "Read the image tag", "read tag"),
      at((s) => s.name === "Check that main did not move", "HEAD check"),
      at((s) => s.name === "Log in to GHCR", "login"),
      at((s) => s.name === "Check that the tag is free", "tag check"),
      at((s) => s.name === "Create the index", "create"),
      at((s) => s.name === "Push the index by digest", "push"),
      at(
        (s) => usesOf(s).startsWith("actions/attest-build-provenance@"),
        "attest"
      ),
      at((s) => s.name === "Tag the attested index", "tag"),
    ]
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  // Атестація обов'язкова: тегування — лише після її успіху
  it("never lets a step or a job go on past a failure", () => {
    for (const [name, body] of Object.entries(jobs())) {
      expect(Object.keys(asMap(body, name)), name).not.toContain(
        "continue-on-error"
      )
      for (const step of steps(name)) {
        expect(
          Object.keys(step),
          `${name}: ${String(step.name)}`
        ).not.toContain("continue-on-error")
        // Без `if` крок іде лише після успіху всіх попередніх
        if (name === PUBLISH)
          expect(Object.keys(step), String(step.name)).not.toContain("if")
      }
    }
  })

  it("shows the digest and the attestation check in the job summary", () => {
    const run = asText(namedStep(PUBLISH, "Summary").run, "run")
    expect(run).toContain('>> "$GITHUB_STEP_SUMMARY"')
    expect(run).toContain("gh attestation verify oci://$IMAGE@$DIGEST")
    expect(run).toContain(
      "--signer-workflow $GITHUB_REPOSITORY/.github/workflows/publish-postgres-image.yml"
    )
    expect(run).toContain("--source-ref refs/heads/main")
    expect(run).toContain("--source-digest $GITHUB_SHA")
  })
})

// ---------------------------------------------------------------------------
// Кроки-сторожі: їхній bash з підставними командами реєстру, GitHub і docker.

type Route = {
  method: string
  url: string
  code: number
  body?: string
  headers?: Record<string, string>
}
type Call = { method: string; url: string; data?: string; args: string[] }

const FAKE_CURL = `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
let method = "GET", out, dump, write, fail = false, head = false, data, url
for (let k = 0; k < args.length; k++) {
  const a = args[k]
  if (a === "-X") method = args[++k]
  else if (a === "-o") out = args[++k]
  else if (a === "-D") dump = args[++k]
  else if (a === "-w") write = args[++k]
  else if (a === "-H" || a === "-u") k++
  else if (a === "--data-binary") data = fs.readFileSync(args[++k].slice(1), "utf8")
  else if (a === "-I") { head = true; method = "HEAD" }
  else if (/^-[a-zA-Z]+$/.test(a)) { if (a.includes("f")) fail = true }
  else url = a
}
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ method, url, data, args }) + "\\n")
let route = JSON.parse(process.env.FAKE_ROUTES).find((r) => r.method === method && r.url === url)
if (route === undefined && url.startsWith("https://ghcr.io/token?"))
  route = { code: 200, body: JSON.stringify({ token: "registry-token" }) }
if (route === undefined) { process.stderr.write("fake curl: no route " + method + " " + url + "\\n"); process.exit(7) }
const head_ = "HTTP/2 " + route.code + "\\r\\n" + Object.entries(route.headers ?? {}).map(([k, v]) => k + ": " + v + "\\r\\n").join("") + "\\r\\n"
if (dump) fs.writeFileSync(dump, head_)
if (fail && route.code >= 400) { process.stderr.write("fake curl: HTTP " + route.code + "\\n"); process.exit(22) }
if (head) process.stdout.write(head_)
else if (out) fs.writeFileSync(out, route.body ?? "")
else process.stdout.write(route.body ?? "")
if (write) process.stdout.write(write.replace("%{http_code}", String(route.code)))
`
const FAKE_GH = `#!/usr/bin/env node
require("node:fs").appendFileSync(process.env.FAKE_LOG, JSON.stringify({ method: "gh", url: "", args: process.argv.slice(2) }) + "\\n")
process.stdout.write(process.env.FAKE_MAIN + "\\n")
`
const FAKE_DOCKER = `#!/usr/bin/env node
require("node:fs").appendFileSync(process.env.FAKE_LOG, JSON.stringify({ method: "docker", url: "", args: process.argv.slice(2) }) + "\\n")
process.stdout.write(process.env.FAKE_INDEX)
`

const IMAGE = "ghcr.io/vsydorenko/simetra-postgres"
const SHA = "a".repeat(40)
const sha256 = (text: string) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`
const D_AMD = `sha256:${"1".repeat(64)}`
const D_ARM = `sha256:${"2".repeat(64)}`

/**
 * Виконує `run` кроку job-а `publish` так, як раннер (`bash -eo pipefail`),
 * з підставними `curl`, `gh`, `docker`. Кожен ключ `env:` кроку тест задає
 * явно: вираз `${{ … }}` у скрипт не потрапляє.
 */
function runStep(
  name: string,
  opts: {
    env?: Record<string, string>
    routes?: Route[]
    main?: string
    index?: string
    dockerfile?: string
    files?: Record<string, string>
  } = {}
) {
  const step = namedStep(PUBLISH, name)
  const env = opts.env ?? {}
  for (const key of Object.keys(envOf(step)))
    if (!(key in env)) throw new Error(`${name}: test gives no env ${key}`)
  const top = asMap(workflow().env, "env")
  const dir = mkdtempSync(join(tmpdir(), "simetra-pg-image-step-"))
  try {
    const bin = join(dir, "bin")
    const temp = join(dir, "temp")
    const work = join(dir, "work")
    mkdirSync(bin)
    mkdirSync(temp)
    mkdirSync(join(work, "docker/postgres"), { recursive: true })
    for (const [file, text] of [
      ["curl", FAKE_CURL],
      ["gh", FAKE_GH],
      ["docker", FAKE_DOCKER],
    ] as const) {
      writeFileSync(join(bin, file), text)
      chmodSync(join(bin, file), 0o755)
    }
    if (opts.dockerfile === undefined)
      copyFileSync(
        join(ROOT, "docker/postgres/Dockerfile"),
        join(work, "docker/postgres/Dockerfile")
      )
    else
      writeFileSync(join(work, "docker/postgres/Dockerfile"), opts.dockerfile)
    for (const [file, text] of Object.entries(opts.files ?? {}))
      writeFileSync(join(temp, file), text)
    const script = join(dir, "step.sh")
    writeFileSync(script, asText(step.run, `${name}: run`))
    const log = join(dir, "calls.jsonl")
    writeFileSync(log, "")
    const output = join(dir, "output")
    writeFileSync(output, "")
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", script],
      {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          IMAGE: asText(top.IMAGE, "env.IMAGE"),
          GITHUB_ACTOR: "owner",
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_SHA: SHA,
          RUNNER_TEMP: temp,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: join(dir, "summary"),
          FAKE_LOG: log,
          FAKE_ROUTES: JSON.stringify(opts.routes ?? []),
          FAKE_MAIN: opts.main ?? SHA,
          FAKE_INDEX: opts.index ?? "",
          ...env,
        },
      }
    )
    const outputs = Object.fromEntries(
      readFileSync(output, "utf8")
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
    )
    const calls = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Call)
    // Файли кроку читаються до прибирання каталогу
    const temps = Object.fromEntries(
      readdirSync(temp).map((f) => [f, readFileSync(join(temp, f), "utf8")])
    )
    return {
      status: result.status,
      log: `${result.stdout}${result.stderr}`,
      outputs,
      calls,
      temps,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const profileWith = (lines: string, stack = "") =>
  `FROM postgres:17.12-trixie@sha256:${"0".repeat(64)} AS profile\nRUN true\n${lines}\nFROM profile AS stack\n${stack}\n`

describe("reading the image tag", () => {
  it("reads <pg>-<n> from the profile stage of the real Dockerfile", () => {
    const run = runStep("Read the image tag")
    expect(run.status, run.log).toBe(0)
    expect(run.outputs.tag).toMatch(/^\d+\.\d+-[1-9]\d*$/)
    expect(run.outputs.tag).toBe(`${run.outputs.pg}-${run.outputs.n}`)
  })

  it("takes the line of the profile stage, not of the stack stage", () => {
    const run = runStep("Read the image tag", {
      dockerfile: profileWith(
        "LABEL org.opencontainers.image.version=17.12-3",
        "LABEL org.opencontainers.image.version=99.9-9"
      ),
    })
    expect(run.status, run.log).toBe(0)
    expect(run.outputs).toEqual({ tag: "17.12-3", pg: "17.12", n: "3" })
  })

  // Код відмови — свій на кожен сторож: рядок без коду іншого сторожа
  it.each([
    [
      "no line in profile",
      profileWith("", "LABEL org.opencontainers.image.version=17.12-1"),
      "PG_IMAGE_TAG_LINE",
    ],
    [
      "two lines in profile",
      profileWith(
        "LABEL org.opencontainers.image.version=17.12-1\nLABEL org.opencontainers.image.version=17.12-2"
      ),
      "PG_IMAGE_TAG_LINE",
    ],
    [
      "n = 0",
      profileWith("LABEL org.opencontainers.image.version=17.12-0"),
      "PG_IMAGE_TAG_FORM",
    ],
    [
      "no n",
      profileWith("LABEL org.opencontainers.image.version=17.12"),
      "PG_IMAGE_TAG_FORM",
    ],
    [
      "a suffix",
      profileWith("LABEL org.opencontainers.image.version=17.12-1-x"),
      "PG_IMAGE_TAG_FORM",
    ],
  ])("refuses a tag line with %s", (_, dockerfile, code) => {
    const run = runStep("Read the image tag", { dockerfile })
    expect(run.status, run.log).not.toBe(0)
    expect(run.log).toContain(code)
    expect(run.outputs).toEqual({})
  })
})

describe("the HEAD check", () => {
  it("passes when the dispatched commit is HEAD of main", () => {
    const run = runStep("Check that main did not move", {
      env: { GH_TOKEN: "t" },
      main: SHA,
    })
    expect(run.status, run.log).toBe(0)
    expect(
      run.calls.some((c) => c.args.join(" ").includes("commits/main"))
    ).toBe(true)
  })

  it("stops a run whose commit is no longer HEAD of main", () => {
    const run = runStep("Check that main did not move", {
      env: { GH_TOKEN: "t" },
      main: "b".repeat(40),
    })
    expect(run.status).not.toBe(0)
    expect(run.log).toContain("PG_IMAGE_STALE_RUN")
  })
})

describe("the tag check", () => {
  const manifestUrl = `https://ghcr.io/v2/vsydorenko/simetra-postgres/manifests/17.12-2`
  const tagsUrl = `https://ghcr.io/v2/vsydorenko/simetra-postgres/tags/list?n=10000`
  const unknown = JSON.stringify({
    errors: [{ code: "MANIFEST_UNKNOWN", message: "manifest unknown" }],
  })
  const check = (manifest: Route | undefined, tags: Route | undefined) =>
    runStep("Check that the tag is free", {
      env: { GH_TOKEN: "t", TAG: "17.12-2", PG: "17.12", N: "2" },
      routes: [manifest, tags].filter((r) => r !== undefined),
    })
  const tagList = (list: string[], headers: Record<string, string> = {}) => ({
    method: "GET",
    url: tagsUrl,
    code: 200,
    body: JSON.stringify({ name: "x", tags: list }),
    headers,
  })
  const free = { method: "GET", url: manifestUrl, code: 404, body: unknown }

  it("lets a free tag above every published <n> through", () => {
    const run = check(
      free,
      tagList(["17.12-1", "17.12", "17.1-9", "18.0-5", "sha256-abc.sig"])
    )
    expect(run.status, run.log).toBe(0)
  })

  it.each([
    ["the tag exists", { ...free, code: 200, body: "{}" }],
    [
      "404 without MANIFEST_UNKNOWN",
      { ...free, body: JSON.stringify({ errors: [{ code: "NAME_UNKNOWN" }] }) },
    ],
    ["MANIFEST_UNKNOWN with another status", { ...free, code: 400 }],
    ["401", { ...free, code: 401, body: unknown }],
    ["500", { ...free, code: 500, body: "" }],
  ])("stops when %s", (_, manifest) => {
    const run = check(manifest, tagList([]))
    expect(run.status).not.toBe(0)
    expect(run.log).toContain("PG_IMAGE_TAG_TAKEN")
  })

  // Плаваючий `<pg>` не має поїхати назад
  it.each([["17.12-2"], ["17.12-3"], ["17.12-10"]])(
    "stops when %s is already published",
    (tag) => {
      const run = check(free, tagList(["17.12-1", tag]))
      expect(run.status).not.toBe(0)
      expect(run.log).toContain("PG_IMAGE_TAG_NOT_NEWER")
    }
  )

  it.each([
    [
      "the tag list fails",
      { method: "GET", url: tagsUrl, code: 404, body: "{}" },
    ],
    ["the tag list has another page", tagList([], { Link: "</v2/x?last=a>" })],
  ])("stops when %s", (_, tags) => {
    const run = check(free, tags)
    expect(run.status).not.toBe(0)
    expect(run.log).toContain("PG_IMAGE_TAGS_UNREAD")
  })
})

describe("creating the index", () => {
  const descriptor = (digest: string, arch: string) => ({
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    digest,
    size: 1000,
    platform: { architecture: arch, os: "linux" },
  })
  const index = (manifests: object[]) =>
    JSON.stringify(
      {
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests,
      },
      null,
      2
    )
  const create = (text: string, amd = D_AMD, arm = D_ARM) =>
    runStep("Create the index", {
      env: { AMD64: amd, ARM64: arm, SOURCE: "https://github.com/owner/repo" },
      index: text,
    })

  it("creates the index once, from exactly the two platform digests", () => {
    const text = index([descriptor(D_AMD, "amd64"), descriptor(D_ARM, "arm64")])
    const run = create(text)
    expect(run.status, run.log).toBe(0)
    expect(run.temps["index.json"]).toBe(text)
    const docker = run.calls.filter((c) => c.method === "docker")
    expect(docker).toHaveLength(1)
    expect(docker[0]!.args).toEqual([
      "buildx",
      "imagetools",
      "create",
      "--dry-run",
      "--annotation",
      "index:org.opencontainers.image.source=https://github.com/owner/repo",
      `${IMAGE}@${D_AMD}`,
      `${IMAGE}@${D_ARM}`,
    ])
  })

  it.each([
    [
      "an extra attestation manifest",
      [
        descriptor(D_AMD, "amd64"),
        descriptor(D_ARM, "arm64"),
        {
          ...descriptor(`sha256:${"3".repeat(64)}`, "unknown"),
          platform: { architecture: "unknown", os: "unknown" },
        },
      ],
    ],
    ["one platform only", [descriptor(D_AMD, "amd64")]],
    [
      "swapped platforms",
      [descriptor(D_AMD, "arm64"), descriptor(D_ARM, "amd64")],
    ],
    [
      "a foreign digest",
      [
        descriptor(D_AMD, "amd64"),
        descriptor(`sha256:${"4".repeat(64)}`, "arm64"),
      ],
    ],
    [
      "one platform twice",
      [descriptor(D_AMD, "amd64"), descriptor(D_AMD, "amd64")],
    ],
  ])("refuses an index with %s", (_, manifests) => {
    const run = create(index(manifests))
    expect(run.status).not.toBe(0)
    expect(run.log).toContain("PG_IMAGE_INDEX_DESCRIPTORS")
  })

  // Крок push кладе байти з типом OCI index: інший тип реєстр прочитав би інакше
  it("refuses an index that is not an OCI image index", () => {
    const docker = JSON.parse(
      index([descriptor(D_AMD, "amd64"), descriptor(D_ARM, "arm64")])
    ) as Record<string, unknown>
    docker.mediaType =
      "application/vnd.docker.distribution.manifest.list.v2+json"
    const run = create(JSON.stringify(docker))
    expect(run.status).not.toBe(0)
    expect(run.log).toContain("PG_IMAGE_INDEX_DESCRIPTORS")
  })

  it.each([
    ["an empty platform digest", "", D_ARM],
    ["a tag in place of a digest", D_AMD, "17.12-1"],
  ])("refuses %s", (_, amd, arm) => {
    const run = create(index([]), amd, arm)
    expect(run.status).not.toBe(0)
    expect(run.log).toContain("PG_IMAGE_PLATFORM_DIGEST")
    expect(run.calls.filter((c) => c.method === "docker")).toEqual([])
  })
})

describe("pushing the index", () => {
  const bytes = '{\n  "schemaVersion": 2\n}\n'
  const digest = sha256(bytes)
  const url = `https://ghcr.io/v2/vsydorenko/simetra-postgres/manifests/${digest}`
  const push = (route: Route) =>
    runStep("Push the index by digest", {
      env: { GH_TOKEN: "t" },
      files: { "index.json": bytes },
      routes: [route],
    })

  it("pushes the created bytes by their own digest, never under a tag", () => {
    const run = push({
      method: "PUT",
      url,
      code: 201,
      headers: { "Docker-Content-Digest": digest },
    })
    expect(run.status, run.log).toBe(0)
    expect(run.outputs).toEqual({ digest })
    const puts = run.calls.filter((c) => c.method === "PUT")
    expect(puts).toEqual([
      expect.objectContaining({ method: "PUT", url, data: bytes }),
    ])
  })

  it.each([
    ["another digest", 201, `sha256:${"5".repeat(64)}`],
    ["a status other than 201", 200, digest],
  ])("stops when the registry answers with %s", (_, code, answered) => {
    const run = push({
      method: "PUT",
      url,
      code,
      headers: { "Docker-Content-Digest": answered },
    })
    expect(run.status).not.toBe(0)
    expect(run.log).toContain("PG_IMAGE_INDEX_PUSH")
    expect(run.outputs).toEqual({})
  })
})

describe("tagging the attested index", () => {
  const bytes = '{\n  "schemaVersion": 2,\n  "manifests": []\n}\n'
  const digest = sha256(bytes)
  const base = "https://ghcr.io/v2/vsydorenko/simetra-postgres/manifests"
  const routes = (pgPointsTo = digest, served = bytes): Route[] => [
    { method: "GET", url: `${base}/${digest}`, code: 200, body: served },
    { method: "PUT", url: `${base}/17.12-2`, code: 201 },
    { method: "PUT", url: `${base}/17.12`, code: 201 },
    {
      method: "HEAD",
      url: `${base}/17.12-2`,
      code: 200,
      headers: { "Docker-Content-Digest": digest },
    },
    {
      method: "HEAD",
      url: `${base}/17.12`,
      code: 200,
      headers: { "Docker-Content-Digest": pgPointsTo },
    },
  ]
  const tag = (list: Route[]) =>
    runStep("Tag the attested index", {
      env: { GH_TOKEN: "t", DIGEST: digest, TAG: "17.12-2", PG: "17.12" },
      routes: list,
    })

  it("puts both tags on the attested bytes, the version tag first", () => {
    const run = tag(routes())
    expect(run.status, run.log).toBe(0)
    const puts = run.calls.filter((c) => c.method === "PUT")
    expect(puts.map((c) => [c.url, c.data])).toEqual([
      [`${base}/17.12-2`, bytes],
      [`${base}/17.12`, bytes],
    ])
    expect(
      run.calls.filter((c) => c.method === "HEAD").map((c) => c.url)
    ).toEqual([`${base}/17.12-2`, `${base}/17.12`])
  })

  it("tags nothing when the registry serves other bytes for the digest", () => {
    const run = tag(routes(digest, `${bytes} `))
    expect(run.status).not.toBe(0)
    expect(run.log).toContain("PG_IMAGE_INDEX_BYTES")
    expect(run.calls.filter((c) => c.method === "PUT")).toEqual([])
  })

  it("stops when a tag does not point to the attested digest", () => {
    const run = tag(routes(`sha256:${"6".repeat(64)}`))
    expect(run.status).not.toBe(0)
    expect(run.log).toContain("PG_IMAGE_TAG_DIGEST")
  })
})
