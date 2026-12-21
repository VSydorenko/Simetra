import { afterEach, describe, expect, it, vi } from "vitest"
import setup, { maintenanceUrl } from "./global-setup"

// Зв'язка без бази: відмови до першого з'єднання. Перевірки локальності й
// тегу — справжні з `prepareRunTemplate`: вони доводять, що зв'язка передає
// вхідні значення входу, а не лише свою відмову

const PASSWORDS = {
  SIMETRA_OWNER_DEV_PASSWORD: "owner",
  SIMETRA_AUTH_DEV_PASSWORD: "auth",
  SIMETRA_RUNTIME_DEV_PASSWORD: "runtime",
  SIMETRA_SIGNALS_DEV_PASSWORD: "signals",
}

function stubEnv(env: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries({
    SIMETRA_TEST_TAG: undefined,
    ...PASSWORDS,
    ...env,
  }))
    vi.stubEnv(name, value)
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("template test globalSetup", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
  ])(
    "refuses when SIMETRA_SUPERUSER_DATABASE_URL is %s, naming the variable and the fix",
    async (_, value) => {
      stubEnv({ SIMETRA_SUPERUSER_DATABASE_URL: value })
      const provide = vi.fn()
      const error = await setup({ provide }).catch((e: unknown) => e)
      expect(error).toMatchObject({ code: "template.test-env-missing" })
      expect((error as Error).message).toContain(
        "SIMETRA_SUPERUSER_DATABASE_URL"
      )
      expect((error as Error).message).toContain(
        "pnpm db:dev up && pnpm db:setup"
      )
      expect(provide).not.toHaveBeenCalled()
    }
  )

  it("passes the address to the entry, which refuses a non-loopback host", async () => {
    stubEnv({
      SIMETRA_SUPERUSER_DATABASE_URL:
        "postgresql://postgres:pw@db.example.com:5432/app",
    })
    await expect(setup({ provide: vi.fn() })).rejects.toMatchObject({
      name: "TestingError",
      code: "testing.not-local",
    })
  })

  it("passes SIMETRA_TEST_TAG to the entry, which checks its form", async () => {
    stubEnv({
      SIMETRA_SUPERUSER_DATABASE_URL:
        "postgresql://postgres:pw@127.0.0.1:54329/app",
      SIMETRA_TEST_TAG: "Not-A-Tag",
    })
    await expect(setup({ provide: vi.fn() })).rejects.toMatchObject({
      code: "testing.invalid-tag",
    })
  })
})

describe("maintenanceUrl", () => {
  it("points the superuser address at the postgres database of the same server", () => {
    expect(
      maintenanceUrl(
        "postgresql://postgres:pw@127.0.0.1:54329/app?sslmode=disable"
      )
    ).toBe("postgresql://postgres:pw@127.0.0.1:54329/postgres?sslmode=disable")
  })

  it("refuses a value that is not a URL without echoing it", () => {
    const error = (() => {
      try {
        return maintenanceUrl("postgresql://postgres:s3cret@[::1")
      } catch (e) {
        return e
      }
    })()
    expect(error).toMatchObject({ code: "template.test-env-invalid" })
    expect((error as Error).message).not.toContain("s3cret")
    expect((error as Error).cause).toBeUndefined()
  })
})
