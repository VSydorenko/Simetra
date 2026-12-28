import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import type {
  FileStorageConfig,
  FileStore,
  ReconcileRefusal,
  ReconcileReport,
} from "simetra/server"
import { buildRuntimeCatalog } from "simetra/compiler"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  runFilesBind,
  runFilesReconcile,
  type FilesPorts,
  type FilesRuntime,
} from "../commands/files"
import { modelWithFilling } from "./helpers/filling-project"

// Поведінка команд — та сама, що в колишніх скриптах шаблону
// `files:bind` / `files:reconcile` (Р-ПГ5Б-15): порти рантайму й сховища
// підставні, тож тест не потребує ні бази, ні S3.

const exec = promisify(execFile)
const BIN = resolve(__dirname, "../../bin/simetra.mjs")

const S3 = {
  SIMETRA_S3_ENDPOINT: "http://127.0.0.1:3900",
  SIMETRA_S3_BUCKET: "app-files",
  SIMETRA_S3_ACCESS_KEY_ID: "GKabc",
  SIMETRA_S3_SECRET_ACCESS_KEY: "secret-value",
  SIMETRA_S3_REGION: "garage",
}
const DSN = "postgresql://simetra_runtime:pw@127.0.0.1:5432/app"
const ENV = { ...S3, SIMETRA_DATABASE_URL: DSN }

const report = (refused: ReconcileRefusal | null): ReconcileReport => ({
  listed: 3,
  deleted: 1,
  refused,
  unknownPrefixes: [],
  rowsWithoutBytes: 0,
  pendingSwept: 0,
})

let dir = ""
let catalogPath = ""
const CATALOG = { probe: "catalog" }

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "simetra-files-commands-"))
  catalogPath = join(dir, "runtime-catalog.json")
  await writeFile(catalogPath, JSON.stringify(CATALOG))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

function harness(runtime: Partial<FilesRuntime>) {
  let closed = 0
  const opened: { dsn: string; catalog: unknown }[] = []
  const stores: { config: FileStorageConfig }[] = []
  const ports: FilesPorts = {
    open: async (dsn, catalog) => {
      opened.push({ dsn, catalog })
      return {
        runtime: runtime as FilesRuntime,
        close: async () => {
          closed++
        },
      }
    },
    store: (config) => {
      const store = { config }
      stores.push(store)
      return store as unknown as FileStore
    },
  }
  return { ports, opened, stores, closed: () => closed }
}

// Типовий порт: рантайм над каталогом застосунку, об'єкт якого оголошує подію.
// Коду застосунку команда не вантажить, тож модулі не звіряє й доходить до
// бази; її за цією адресою немає.
describe("the file commands over a project with a declared event", () => {
  it("open the runtime without object modules", async () => {
    const path = join(dir, "filling-catalog.json")
    const catalog = buildRuntimeCatalog(await modelWithFilling())
    expect(catalog.objects.some((o) => o.filling !== undefined)).toBe(true)
    await writeFile(path, JSON.stringify(catalog))
    const result = await runFilesReconcile(
      { catalogPath: path },
      {
        ...S3,
        SIMETRA_DATABASE_URL: "postgresql://nobody:pw@127.0.0.1:1/app",
      }
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("command.unavailable")
  })
})

describe("simetra files-reconcile", () => {
  it("prints the report and exits 0 when nothing was refused", async () => {
    const h = harness({ reconcileFiles: async () => report(null) })
    const result = await runFilesReconcile({ catalogPath }, ENV, h.ports)
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(report(null))
    expect(h.opened).toEqual([{ dsn: DSN, catalog: CATALOG }])
    expect(h.closed()).toBe(1)
  })

  it("exits non-zero on a refused run, still printing the report", async () => {
    const h = harness({ reconcileFiles: async () => report("recovery") })
    const result = await runFilesReconcile({ catalogPath }, ENV, h.ports)
    expect(result.exitCode).not.toBe(0)
    expect(JSON.parse(result.stdout).refused).toBe("recovery")
    expect(result.stderr).toContain("(files-reconcile-refused)")
    expect(result.stderr).toContain("pnpm files:bind")
    expect(h.closed()).toBe(1)
  })

  it("forwards the reconciliation log entries to stderr", async () => {
    const h = harness({
      reconcileFiles: async (_store, options) => {
        options.log({ kind: "unknown-prefix", prefix: "x" })
        return report(null)
      },
    })
    const result = await runFilesReconcile({ catalogPath }, ENV, h.ports)
    expect(result.stderr).toBe(
      `${JSON.stringify({ kind: "unknown-prefix", prefix: "x" })}\n`
    )
  })

  it("without S3 exits non-zero with files-not-configured and opens nothing", async () => {
    const h = harness({ reconcileFiles: async () => report(null) })
    const result = await runFilesReconcile(
      { catalogPath },
      { SIMETRA_DATABASE_URL: DSN },
      h.ports
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("SIMETRA_S3_ENDPOINT")
    expect(result.stderr).toContain("pnpm files:reconcile")
    expect(result.stderr).toContain("(files-not-configured)")
    expect(h.opened).toHaveLength(0)
    expect(h.stores).toHaveLength(0)
  })
})

describe("simetra files-bind", () => {
  it("binds the store built from the environment and closes the pool", async () => {
    const bound: unknown[] = []
    const h = harness({
      bindFileStore: async (store) => void bound.push(store),
    })
    const result = await runFilesBind(
      { catalogPath, ifConfigured: false },
      ENV,
      h.ports
    )
    expect(result.exitCode).toBe(0)
    expect(bound).toEqual(h.stores)
    expect(h.stores[0]).toEqual({
      config: {
        endpoint: S3.SIMETRA_S3_ENDPOINT,
        bucket: S3.SIMETRA_S3_BUCKET,
        accessKeyId: S3.SIMETRA_S3_ACCESS_KEY_ID,
        secretAccessKey: S3.SIMETRA_S3_SECRET_ACCESS_KEY,
        region: S3.SIMETRA_S3_REGION,
      },
    })
    expect(h.opened).toEqual([{ dsn: DSN, catalog: CATALOG }])
    expect(h.closed()).toBe(1)
    expect(result.stdout + result.stderr).not.toContain("secret-value")
  })

  it("exits non-zero when the runtime refuses, and closes the pool", async () => {
    const h = harness({
      bindFileStore: async () => {
        throw new Error("foreign-bucket: the bucket is bound elsewhere")
      },
    })
    const result = await runFilesBind(
      { catalogPath, ifConfigured: false },
      ENV,
      h.ports
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("foreign-bucket")
    expect(h.closed()).toBe(1)
  })

  it("without S3 exits non-zero with files-not-configured and builds nothing", async () => {
    const h = harness({ bindFileStore: async () => undefined })
    const result = await runFilesBind(
      { catalogPath, ifConfigured: false },
      { SIMETRA_DATABASE_URL: DSN },
      h.ports
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("pnpm files:bind")
    expect(result.stderr).toContain("(files-not-configured)")
    expect(h.opened).toHaveLength(0)
    expect(h.stores).toHaveLength(0)
  })

  it("--if-configured without S3 exits 0 with no DSN and no catalog", async () => {
    const h = harness({ bindFileStore: async () => undefined })
    const result = await runFilesBind(
      { catalogPath: join(dir, "missing.json"), ifConfigured: true },
      {},
      h.ports
    )
    expect(result).toEqual({
      exitCode: 0,
      stdout:
        "simetra files-bind: no file storage is configured, nothing bound\n",
      stderr: "",
    })
    expect(h.opened).toHaveLength(0)
  })

  it("refuses without the DSN before opening anything", async () => {
    const h = harness({ bindFileStore: async () => undefined })
    const result = await runFilesBind(
      { catalogPath, ifConfigured: true },
      S3,
      h.ports
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("SIMETRA_DATABASE_URL")
    expect(result.stderr).toContain("(files-runtime-url-missing)")
    expect(h.opened).toHaveLength(0)
  })

  it("refuses an unreadable catalog before opening anything", async () => {
    const h = harness({ bindFileStore: async () => undefined })
    const result = await runFilesBind(
      { catalogPath: join(dir, "missing.json"), ifConfigured: false },
      ENV,
      h.ports
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("(files-catalog-unreadable)")
    expect(h.opened).toHaveLength(0)
  })
})

describe("the file commands refuse the server's S3 config", () => {
  const partial: Record<string, string> = { ...ENV, SIMETRA_S3_REGION: "" }
  it.each([
    [
      "files-bind",
      "a half-set environment",
      partial,
      "files-config-incomplete",
    ],
    [
      "files-reconcile",
      "a half-set environment",
      partial,
      "files-config-incomplete",
    ],
    [
      "files-bind",
      "an endpoint without a scheme",
      { ...ENV, SIMETRA_S3_ENDPOINT: "garage:3900" },
      "files-config-invalid",
    ],
    [
      "files-bind --if-configured",
      "a half-set environment",
      partial,
      "files-config-incomplete",
    ],
  ])(
    "%s on %s: refuses with %s and never prints the key",
    async (command, _case, env, code) => {
      const h = harness({
        bindFileStore: async () => undefined,
        reconcileFiles: async () => report(null),
      })
      const result =
        command === "files-reconcile"
          ? await runFilesReconcile({ catalogPath }, env, h.ports)
          : await runFilesBind(
              { catalogPath, ifConfigured: command !== "files-bind" },
              env,
              h.ports
            )
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain(`(${code})`)
      expect(result.stdout + result.stderr).not.toContain("secret-value")
      expect(h.opened).toHaveLength(0)
    }
  )
})

it("bin loads files-bind under plain node: --if-configured without S3 exits 0", async () => {
  // Чисте оточення: без `SIMETRA_S3_*` і DSN, лише те, що потрібно Node
  const { stdout } = await exec(
    process.execPath,
    [BIN, "files-bind", "generated/runtime-catalog.json", "--if-configured"],
    { cwd: dir, env: { PATH: process.env.PATH ?? "" } }
  )
  expect(stdout).toContain("nothing bound")
}, 60_000)
