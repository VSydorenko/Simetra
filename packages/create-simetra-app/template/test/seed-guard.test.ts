import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const SEED = fileURLToPath(new URL("../scripts/seed.mjs", import.meta.url))
const DB_SETUP = fileURLToPath(
  new URL("../scripts/db-setup.mjs", import.meta.url)
)
// 192.0.2.1 (TEST-NET-1) не відповідає: без відмови до `connect()` скрипт
// завис би до таймауту, а пароль пішов би на чужий хост
const REMOTE = "postgres://owner:secret@192.0.2.1:5432/db"

describe("seed script", () => {
  it("refuses a remote host before connecting", () => {
    const run = spawnSync(process.execPath, [SEED, "1"], {
      env: { ...process.env, SIMETRA_OWNER_DATABASE_URL: REMOTE },
      encoding: "utf8",
      timeout: 5000,
    })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("testing.not-local")
  })
})

describe("db-setup script", () => {
  it("refuses a remote host before the first write", () => {
    // Без `dev-check --host-only` перший крок (`simetra roles`) пішов би на
    // чужий хост від суперкористувача й чекав би з'єднання до таймауту
    const run = spawnSync(process.execPath, [DB_SETUP], {
      env: {
        ...process.env,
        SIMETRA_SUPERUSER_DATABASE_URL: REMOTE,
        SIMETRA_AUTH_DATABASE_URL: REMOTE,
        SIMETRA_OWNER_DATABASE_URL: REMOTE,
      },
      encoding: "utf8",
      timeout: 20_000,
    })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("testing.not-local")
  }, 30_000)
})
