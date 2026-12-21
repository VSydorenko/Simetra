// Скрипти оператора дублюють розбір `SIMETRA_S3_*` (`scripts/files-config.mjs`),
// бо голий `node` не вантажить `src/server/*.ts`. Тест не дає дублю розійтися з
// `fileStorageConfig`: той самий вхід — той самий результат чи та сама відмова.
import { afterEach, describe, expect, it, vi } from "vitest"
import { fileStorageConfig } from "../src/server/config"
import { fileStorageFromEnv } from "../scripts/files-config.mjs"

const NAMES = [
  "SIMETRA_S3_ENDPOINT",
  "SIMETRA_S3_BUCKET",
  "SIMETRA_S3_ACCESS_KEY_ID",
  "SIMETRA_S3_SECRET_ACCESS_KEY",
  "SIMETRA_S3_REGION",
] as const
const SECRET = "very-secret-key-value"
const ALL: Record<string, string> = {
  SIMETRA_S3_ENDPOINT: "http://127.0.0.1:3900",
  SIMETRA_S3_BUCKET: "app-files",
  SIMETRA_S3_ACCESS_KEY_ID: "GKabc",
  SIMETRA_S3_SECRET_ACCESS_KEY: SECRET,
  SIMETRA_S3_REGION: "garage",
}

const sets: [string, Record<string, string>][] = [
  ["none", {}],
  ["all five", ALL],
  ...NAMES.map((name): [string, Record<string, string>] => {
    const { [name]: _gone, ...rest } = ALL
    return [`${name} missing`, rest]
  }),
  ...NAMES.map((name): [string, Record<string, string>] => [
    `${name} empty`,
    { ...ALL, [name]: "" },
  ]),
  ["endpoint without scheme", { ...ALL, SIMETRA_S3_ENDPOINT: "garage:3900" }],
  ["endpoint ftp", { ...ALL, SIMETRA_S3_ENDPOINT: "ftp://x" }],
]

function outcome(run: () => unknown) {
  try {
    return { value: run() }
  } catch (error) {
    return { thrown: (error as Error).message }
  }
}

afterEach(() => vi.unstubAllEnvs())

describe("file storage config: script copy and server parser agree", () => {
  it.each(sets)("%s", (_label, env) => {
    for (const name of NAMES) vi.stubEnv(name, undefined as never)
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    const server = outcome(() => fileStorageConfig())
    const script = outcome(() => fileStorageFromEnv(env))
    expect(script).toEqual(server)
    if ("thrown" in script) expect(script.thrown).not.toContain(SECRET)
  })
})
