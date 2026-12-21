import { describe, expect, it } from "vitest"
import { runBind } from "../scripts/files-bind.mjs"
import { runReconcile } from "../scripts/files-reconcile.mjs"
import {
  fileStorageFromEnv,
  FilesScriptError,
} from "../scripts/files-config.mjs"
import { fileStorageConfig } from "../src/server/config"

const ENV = {
  SIMETRA_S3_ENDPOINT: "http://127.0.0.1:3900",
  SIMETRA_S3_BUCKET: "app-files",
  SIMETRA_S3_ACCESS_KEY_ID: "GKabc",
  SIMETRA_S3_SECRET_ACCESS_KEY: "secret-value",
  SIMETRA_S3_REGION: "garage",
}

const report = (refused: string | null) => ({
  listed: 3,
  deleted: 1,
  refused,
  unknownPrefixes: [],
  rowsWithoutBytes: 0,
  pendingSwept: 0,
})

function harness(runtime: Record<string, unknown>) {
  const out = { logs: [] as string[], errors: [] as string[] } as {
    logs: string[]
    errors: string[]
    log: (m: string) => void
    error: (m: string) => void
  }
  out.log = (m) => out.logs.push(m)
  out.error = (m) => out.errors.push(m)
  let closed = 0
  const stores: unknown[] = []
  return {
    out,
    closed: () => closed,
    stores,
    deps: {
      open: (async () => ({
        runtime,
        close: async () => {
          closed++
        },
      })) as never,
      store: ((config: unknown) => {
        const store = { config }
        stores.push(store)
        return store
      }) as never,
      out: out as never,
    },
  }
}

describe("file operator scripts (Р-ПГ5Б-15)", () => {
  it("files:reconcile prints the report and exits 0 when nothing was refused", async () => {
    const h = harness({ reconcileFiles: async () => report(null) })
    expect(await runReconcile(ENV, h.deps)).toBe(0)
    expect(JSON.parse(h.out.logs[0] ?? "")).toEqual(report(null))
    expect(h.closed()).toBe(1)
  })

  it("files:reconcile exits non-zero on a refused run, still printing the report", async () => {
    const h = harness({ reconcileFiles: async () => report("recovery") })
    expect(await runReconcile(ENV, h.deps)).not.toBe(0)
    expect(JSON.parse(h.out.logs[0] ?? "").refused).toBe("recovery")
    expect(h.out.errors.join("\n")).toContain("(files-reconcile-refused)")
    expect(h.closed()).toBe(1)
  })

  it("files:reconcile forwards the reconciliation log entries to stderr", async () => {
    const h = harness({
      reconcileFiles: async (
        _store: unknown,
        options: { log: (e: unknown) => void }
      ) => {
        options.log({ kind: "unknown-prefix", prefix: "x" })
        return report(null)
      },
    })
    await runReconcile(ENV, h.deps)
    expect(h.out.errors).toEqual([
      JSON.stringify({ kind: "unknown-prefix", prefix: "x" }),
    ])
  })

  it("files:reconcile without S3 exits non-zero with the four-part message", async () => {
    const h = harness({ reconcileFiles: async () => report(null) })
    expect(await runReconcile({}, h.deps)).not.toBe(0)
    const text = h.out.errors.join("\n")
    expect(text).toContain("SIMETRA_S3_ENDPOINT")
    expect(text).toContain("(files-not-configured)")
    expect(h.stores).toHaveLength(0)
  })

  it("files:bind binds the store built from the environment and closes the pool", async () => {
    const bound: unknown[] = []
    const h = harness({ bindFileStore: async (s: unknown) => bound.push(s) })
    expect(await runBind(ENV, h.deps)).toBe(0)
    expect(bound).toEqual(h.stores)
    expect(h.stores[0]).toEqual({
      config: {
        endpoint: ENV.SIMETRA_S3_ENDPOINT,
        bucket: ENV.SIMETRA_S3_BUCKET,
        accessKeyId: ENV.SIMETRA_S3_ACCESS_KEY_ID,
        secretAccessKey: ENV.SIMETRA_S3_SECRET_ACCESS_KEY,
        region: ENV.SIMETRA_S3_REGION,
      },
    })
    expect(h.closed()).toBe(1)
  })

  it("files:bind exits non-zero when the runtime refuses, and closes the pool", async () => {
    const h = harness({
      bindFileStore: async () => {
        throw new Error("foreign-bucket: the bucket is bound elsewhere")
      },
    })
    expect(await runBind(ENV, h.deps)).not.toBe(0)
    expect(h.out.errors.join("\n")).toContain("foreign-bucket")
    expect(h.closed()).toBe(1)
  })

  it("files:bind without S3 exits non-zero and builds nothing", async () => {
    const h = harness({ bindFileStore: async () => undefined })
    expect(await runBind({}, h.deps)).not.toBe(0)
    expect(h.out.errors.join("\n")).toContain("(files-not-configured)")
    expect(h.stores).toHaveLength(0)
  })

  it("a half-set environment is files-config-incomplete and never leaks the key", () => {
    const { SIMETRA_S3_REGION: _region, ...partial } = ENV
    let message = ""
    try {
      fileStorageFromEnv(partial)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain("SIMETRA_S3_REGION")
    expect(message).toContain("(files-config-incomplete)")
    expect(message).not.toContain(ENV.SIMETRA_S3_SECRET_ACCESS_KEY)
  })

  // Розбір один — сервера; скрипт лише перекладає відмову. Тест тримає код:
  // скрипт відмовляє тим самим кодом, що й сервер на старті
  it.each([
    ["a half-set environment", { ...ENV, SIMETRA_S3_REGION: "" }],
    ["an endpoint without a scheme", { ...ENV, SIMETRA_S3_ENDPOINT: "x:1" }],
  ])("%s: the script refuses with the server's code", (_case, env) => {
    const codeOf = (run: () => unknown): unknown => {
      try {
        run()
      } catch (error) {
        return (error as { code?: unknown }).code
      }
      return undefined
    }
    const server = codeOf(() => fileStorageConfig(env))
    expect(server).toMatch(/^files-config-(incomplete|invalid)$/)
    expect(codeOf(() => fileStorageFromEnv(env))).toBe(server)
    expect(() => fileStorageFromEnv(env)).toThrow(FilesScriptError)
  })

  it("accepts only an http(s) endpoint", () => {
    expect(() =>
      fileStorageFromEnv({ ...ENV, SIMETRA_S3_ENDPOINT: "garage:3900" })
    ).toThrow(/files-config-invalid/)
  })
})
