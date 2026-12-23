// Захист від хибно-зеленого (`playwright-gate.mjs`): `skipped`, `flaky`,
// перервано й нуль тестів червоніють; чистий звіт проходить.
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  ACCEPTANCE_MIN_TESTS,
  APP_THEME_MIN_TESTS,
  FILES_MIN_TESTS,
  LOGIN_NATIVE_MIN_TESTS,
  REQUIRED_SPECS,
  THEME_MIN_TESTS,
  checkReport,
} from "./playwright-gate.mjs"

const report = (...statuses: Array<[string, string]>) => ({
  suites: [
    {
      specs: statuses.map(([title, status]) => ({
        title,
        tests: [
          { status, expectedStatus: "passed", results: [{ status: "passed" }] },
        ],
      })),
    },
  ],
})

describe("playwright-gate", () => {
  it("passes a report of expected tests", () => {
    expect(checkReport(report(["a", "expected"], ["b", "expected"]))).toEqual(
      []
    )
  })

  it("fails on a skipped test", () => {
    expect(checkReport(report(["a", "expected"], ["b", "skipped"]))).toEqual([
      "skipped: b",
    ])
  })

  it("fails on a flaky test", () => {
    expect(checkReport(report(["a", "flaky"]))).toEqual(["flaky: a"])
  })

  it("fails on a failed test", () => {
    expect(checkReport(report(["a", "unexpected"]))).toEqual(["unexpected: a"])
  })

  it("fails on an interrupted attempt", () => {
    const interrupted = {
      suites: [
        {
          specs: [
            {
              title: "a",
              tests: [
                {
                  status: "expected",
                  expectedStatus: "passed",
                  results: [{ status: "interrupted" }],
                },
              ],
            },
          ],
        },
      ],
    }
    expect(checkReport(interrupted)).toEqual(["interrupted: a"])
  })

  it("fails on a test.fail() test whose body fails, in an ordinary spec", () => {
    const failing = {
      suites: [
        {
          specs: [
            {
              title: "a",
              tests: [
                {
                  status: "expected",
                  expectedStatus: "failed",
                  results: [{ status: "failed" }],
                },
              ],
            },
          ],
        },
      ],
    }
    expect(checkReport(failing)).toEqual(["expected to failed: a"])
  })

  it("fails on a report with no tests", () => {
    expect(checkReport({ suites: [] })).toEqual(["the report has no tests"])
  })

  it("reads nested suites", () => {
    const nested = {
      suites: [{ suites: [report(["deep", "skipped"]).suites[0]] }],
    }
    expect(checkReport(nested)).toEqual(["skipped: deep"])
  })

  // Гейт вимагає тестів приймання (П4-D §8.4)
  describe("required specs", () => {
    const spec = (file: string, status = "expected", title = `t-${file}`) => ({
      title,
      file,
      tests: [
        { status, expectedStatus: "passed", results: [{ status: "passed" }] },
      ],
    })
    const acceptance = (n: number, status = "expected") =>
      Array.from({ length: n }, (_, i) =>
        spec("acceptance.spec.ts", status, `scenario ${i}`)
      )
    const files = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        spec("files.spec.ts", "expected", `file ${i}`)
      )
    const theme = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        spec("theme-tailwind.spec.ts", "expected", `cascade ${i}`)
      )
    const appTheme = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        spec("theme.spec.ts", "expected", `theme ${i}`)
      )
    const loginNative = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        spec("login-native.spec.ts", "expected", `native ${i}`)
      )
    const reportOf = (...specs: Array<ReturnType<typeof spec>>) => ({
      suites: [{ specs }],
    })

    it("requires acceptance.spec.ts with the scenario count", () => {
      expect(REQUIRED_SPECS).toEqual([
        { file: "acceptance.spec.ts", minTests: ACCEPTANCE_MIN_TESTS },
        { file: "files.spec.ts", minTests: FILES_MIN_TESTS },
        { file: "theme-tailwind.spec.ts", minTests: THEME_MIN_TESTS },
        { file: "theme.spec.ts", minTests: APP_THEME_MIN_TESTS },
        { file: "login-native.spec.ts", minTests: LOGIN_NATIVE_MIN_TESTS },
      ])
      expect(ACCEPTANCE_MIN_TESTS).toBe(3)
      expect(FILES_MIN_TESTS).toBe(5)
      expect(THEME_MIN_TESTS).toBe(3)
      expect(APP_THEME_MIN_TESTS).toBe(7)
      expect(LOGIN_NATIVE_MIN_TESTS).toBe(2)
    })

    it("fails when login-native.spec.ts lacks a case", () => {
      const report = reportOf(
        ...acceptance(3),
        ...files(5),
        ...theme(3),
        ...appTheme(7),
        ...loginNative(1)
      )
      expect(checkReport(report, REQUIRED_SPECS)).toEqual([
        "required spec login-native.spec.ts has 1 passed test(s), needs 2",
      ])
    })

    it("fails when files.spec.ts lacks a scenario", () => {
      const report = reportOf(
        ...acceptance(3),
        ...files(4),
        ...theme(3),
        ...appTheme(7),
        ...loginNative(2)
      )
      expect(checkReport(report, REQUIRED_SPECS)).toEqual([
        "required spec files.spec.ts has 4 passed test(s), needs 5",
      ])
    })

    it("passes when the file carries every scenario", () => {
      const report = reportOf(
        spec("ssr.spec.ts"),
        ...acceptance(3),
        ...files(5),
        ...theme(3),
        ...appTheme(7),
        ...loginNative(2)
      )
      expect(checkReport(report, REQUIRED_SPECS)).toEqual([])
    })

    it("fails when the file is missing (renamed)", () => {
      const report = reportOf(
        spec("ssr.spec.ts"),
        spec("accept.spec.ts"),
        ...files(5),
        ...theme(3),
        ...appTheme(7),
        ...loginNative(2)
      )
      expect(checkReport(report, REQUIRED_SPECS)).toEqual([
        "required spec acceptance.spec.ts has 0 passed test(s), needs 3",
      ])
    })

    it("fails when theme-tailwind.spec.ts lacks a case", () => {
      const report = reportOf(
        ...acceptance(3),
        ...files(5),
        ...theme(2),
        ...appTheme(7),
        ...loginNative(2)
      )
      expect(checkReport(report, REQUIRED_SPECS)).toEqual([
        "required spec theme-tailwind.spec.ts has 2 passed test(s), needs 3",
      ])
    })

    it("fails when theme.spec.ts lacks a case", () => {
      const report = reportOf(
        ...acceptance(3),
        ...files(5),
        ...theme(3),
        ...appTheme(6),
        ...loginNative(2)
      )
      expect(checkReport(report, REQUIRED_SPECS)).toEqual([
        "required spec theme.spec.ts has 6 passed test(s), needs 7",
      ])
    })

    it("fails when a scenario is missing", () => {
      expect(
        checkReport(
          reportOf(
            ...acceptance(2),
            ...files(5),
            ...theme(3),
            ...appTheme(7),
            ...loginNative(2)
          ),
          REQUIRED_SPECS
        )
      ).toEqual([
        "required spec acceptance.spec.ts has 2 passed test(s), needs 3",
      ])
    })

    it("fails when the file is skipped, reporting the skips too", () => {
      const problems = checkReport(
        reportOf(
          spec("ssr.spec.ts"),
          ...acceptance(3, "skipped"),
          ...theme(3),
          ...appTheme(7),
          ...loginNative(2)
        ),
        REQUIRED_SPECS
      )
      expect(problems).toContain("skipped: scenario 0")
      expect(problems).toContain(
        "required spec acceptance.spec.ts has 0 passed test(s), needs 3"
      )
    })

    it("takes the file from the enclosing suite and a nested path", () => {
      const report = {
        suites: [
          {
            file: "e2e/acceptance.spec.ts",
            suites: [
              {
                specs: acceptance(3).map(({ file: _file, ...rest }) => rest),
              },
            ],
          },
          {
            specs: [
              ...files(5),
              ...theme(3),
              ...appTheme(7),
              ...loginNative(2),
            ],
          },
        ],
      }
      // Файл лише на верхньому наборі: вкладений `describe` його не повторює
      expect(checkReport(report, REQUIRED_SPECS)).toEqual([])
    })

    it("does not count a test.fail() scenario as passed", () => {
      const failing = (i: number) => ({
        title: `scenario ${i}`,
        file: "acceptance.spec.ts",
        tests: [
          {
            status: "expected",
            expectedStatus: "failed",
            results: [{ status: "failed" }],
          },
        ],
      })
      const problems = checkReport(
        reportOf(
          ...[0, 1, 2].map(failing),
          ...theme(3),
          ...appTheme(7),
          ...loginNative(2)
        ),
        REQUIRED_SPECS
      )
      expect(problems).toContain("expected to failed: scenario 0")
      expect(problems).toContain(
        "required spec acceptance.spec.ts has 0 passed test(s), needs 3"
      )
    })

    it("does not count one test repeated in several projects as scenarios", () => {
      const once = spec("acceptance.spec.ts", "expected", "scenario 0")
      expect(
        checkReport(
          reportOf(
            once,
            once,
            once,
            ...files(5),
            ...theme(3),
            ...appTheme(7),
            ...loginNative(2)
          ),
          REQUIRED_SPECS
        )
      ).toEqual([
        "required spec acceptance.spec.ts has 1 passed test(s), needs 3",
      ])
    })

    it("does not accept a file whose name only ends the same way", () => {
      const report = reportOf(
        ...Array.from({ length: 3 }, () => spec("my-acceptance.spec.ts")),
        ...files(5),
        ...theme(3),
        ...appTheme(7),
        ...loginNative(2)
      )
      expect(checkReport(report, REQUIRED_SPECS)).toHaveLength(1)
    })

    it("the command applies the required specs to the report file", () => {
      const dir = mkdtempSync(join(tmpdir(), "gate-"))
      const path = join(dir, "report.json")
      writeFileSync(path, JSON.stringify(reportOf(spec("ssr.spec.ts"))))
      const run = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("./playwright-gate.mjs", import.meta.url)),
          path,
        ],
        { encoding: "utf8" }
      )
      expect(run.status).toBe(1)
      expect(run.stderr).toContain("required spec acceptance.spec.ts")
      writeFileSync(
        path,
        JSON.stringify(
          reportOf(
            spec("ssr.spec.ts"),
            ...acceptance(3),
            ...files(5),
            ...theme(3),
            ...appTheme(7),
            ...loginNative(2)
          )
        )
      )
      const clean = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("./playwright-gate.mjs", import.meta.url)),
          path,
        ],
        { encoding: "utf8" }
      )
      expect(clean.status).toBe(0)
    })
  })
})
