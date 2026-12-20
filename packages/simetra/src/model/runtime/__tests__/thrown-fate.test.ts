import { describe, expect, it } from "vitest"
import { CommandFailure, thrownFate, wireFate } from "../errors"

// Єдине звуження `fate` (спека журналу «Сервер» §5.3): чуже значення, виняток
// без поля й пастка читання — `unknown`, ніколи `not_applied`.
describe("thrownFate", () => {
  const revokedProxy = () => {
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    return proxy
  }
  const failing = (fate: unknown) =>
    new CommandFailure({ code: "command.busy", fate } as never)
  it.each<[string, string, () => unknown]>([
    ["fate applied", "applied", () => failing("applied")],
    ["fate not_applied", "not_applied", () => failing("not_applied")],
    ["fate unknown", "unknown", () => failing("unknown")],
    ["no fate", "unknown", () => new CommandFailure({ code: "command.busy" })],
    ["a fate outside WRITE_FATES", "unknown", () => failing("maybe")],
    ["an Error", "unknown", () => new Error("x")],
    ["a revoked Proxy", "unknown", revokedProxy],
    [
      "a fate getter that throws",
      "unknown",
      () =>
        new CommandFailure(
          Object.defineProperty({ code: "command.busy" }, "fate", {
            get() {
              throw new Error("getter")
            },
          }) as never
        ),
    ],
  ])("%s gives %s", (_, expected, make) => {
    expect(thrownFate(make())).toBe(expected)
  })
})

// Звуження значення з відповіді: член `WRITE_FATES` — як є, решта — `unknown`.
describe("wireFate", () => {
  it.each<[unknown, string]>([
    ["applied", "applied"],
    ["not_applied", "not_applied"],
    ["unknown", "unknown"],
    ["maybe", "unknown"],
    ["NOT_APPLIED", "unknown"],
    [{ fate: "not_applied" }, "unknown"],
    [null, "unknown"],
    [undefined, "unknown"],
  ])("%o gives %s", (value, expected) => {
    expect(wireFate(value)).toBe(expected)
  })
})
