import { describe, expect, it } from "vitest"
import { fileStorageConfig } from "../src/server/config"
import { startStack } from "../scripts/db-dev.mjs"
import { filesEnvironment, initGarage } from "../scripts/garage-init.mjs"

describe("dev stack files (Р-ПГ5Б-16)", () => {
  it("writes the five SIMETRA_S3_* variables the host accepts", () => {
    const env = filesEnvironment({ s3Port: 3911 })
    expect(env.SIMETRA_S3_ENDPOINT).toBe("http://127.0.0.1:3911")
    expect(env.SIMETRA_GARAGE_S3_PORT).toBe("3911")
    // Ідентифікатор ключа Garage — `GK` і 24 hex; секрет — 64 hex
    expect(env.SIMETRA_S3_ACCESS_KEY_ID).toMatch(/^GK[0-9a-f]{24}$/)
    expect(env.SIMETRA_S3_SECRET_ACCESS_KEY).toMatch(/^[0-9a-f]{64}$/)
    const before = { ...process.env }
    try {
      for (const [name, value] of Object.entries(env))
        if (name.startsWith("SIMETRA_S3_")) process.env[name] = value
      expect(fileStorageConfig()?.bucket).toBe(env.SIMETRA_S3_BUCKET)
    } finally {
      process.env = before
    }
  })

  it("generates a fresh key and node secrets each time", () => {
    const a = filesEnvironment()
    const b = filesEnvironment()
    expect(a.SIMETRA_S3_ACCESS_KEY_ID).not.toBe(b.SIMETRA_S3_ACCESS_KEY_ID)
    expect(a.GARAGE_RPC_SECRET).not.toBe(b.GARAGE_RPC_SECRET)
  })

  it("starts the stack with the files profile on request", () => {
    const options: unknown[] = []
    startStack((_args: string[], o: unknown) => options.push(o), {
      files: true,
    })
    expect(options[0]).toEqual({ signals: false, files: true })
  })

  // Фейковий вузол: стан змінюють лише команди, які його справді змінюють
  function fakeNode(state: {
    role: string | null
    keys: string[]
    buckets: string[]
    granted: boolean
  }) {
    const commands: string[] = []
    const exec = (args: string[]): string => {
      const [, , , , , , cmd, ...rest] = args
      const line = `${cmd} ${rest.join(" ")}`.trim()
      if (cmd === "json-api") {
        const [endpoint, payload] = rest
        if (endpoint === "GetClusterStatus")
          return JSON.stringify({ nodes: [{ id: "n1", role: state.role }] })
        if (endpoint === "GetClusterLayout")
          return JSON.stringify({ version: 0 })
        if (endpoint === "ListKeys")
          return JSON.stringify(state.keys.map((id) => ({ id })))
        if (endpoint === "ListBuckets")
          return JSON.stringify(
            state.buckets.map((b) => ({ globalAliases: [b] }))
          )
        if (endpoint === "GetBucketInfo") {
          expect(JSON.parse(payload ?? "{}")).toEqual({ globalAlias: "files" })
          return JSON.stringify({
            keys: state.granted
              ? [
                  {
                    accessKeyId: "GKid",
                    permissions: { read: true, write: true, owner: true },
                  },
                ]
              : [],
          })
        }
        throw new Error(`unexpected ${endpoint}`)
      }
      commands.push(line)
      return ""
    }
    return { exec, commands }
  }

  const env = {
    SIMETRA_S3_ACCESS_KEY_ID: "GKid",
    SIMETRA_S3_SECRET_ACCESS_KEY: "sec",
    SIMETRA_S3_BUCKET: "files",
  }

  it("creates the layout, the key, the bucket and the grant on a fresh node", () => {
    const node = fakeNode({ role: null, keys: [], buckets: [], granted: false })
    initGarage(node.exec, env)
    expect(node.commands).toEqual([
      "layout assign -z dc1 -c 1G n1",
      "layout apply --version 1",
      "key import --yes -n files GKid sec",
      "bucket create files",
      "bucket allow --read --write --owner files --key GKid",
    ])
  })

  it("changes nothing on a node that is already set up", () => {
    const node = fakeNode({
      role: "dc1",
      keys: ["GKid"],
      buckets: ["files"],
      granted: true,
    })
    initGarage(node.exec, env)
    expect(node.commands).toEqual([])
  })
})
