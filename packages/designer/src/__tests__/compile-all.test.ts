import { execFile } from "node:child_process"
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import { TOOL_PIPELINE } from "./helpers/budget"
import { runTool } from "../cli/command"
import {
  findMetadataDirs,
  readBaseMetadata,
  stageMetadataDirs,
} from "../cli/metadata-dirs"
import { toolByName } from "../tools/catalog"
import { tmpProject } from "./helpers/tmp-project"
import { expectClean } from "../../../simetra/test/support"
import {
  REPORT_FILE,
  stockReportFiles,
} from "../../../simetra/src/compiler/__tests__/fixtures/stock-report"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"

const exec = promisify(execFile)
const BIN = resolve(__dirname, "../../bin/simetra.mjs")
const compile = toolByName("compile")!
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true })))
})

const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd })

async function emptyDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "simetra-designer-"))
  roots.push(root)
  return root
}

async function gitProject(): Promise<{ root: string; project: string }> {
  const p = await tmpProject()
  roots.push(p.root)
  await git(p.root, "init", "-q")
  await git(p.root, "config", "user.email", "t@example.com")
  await git(p.root, "config", "user.name", "t")
  await git(p.root, "add", "metadata")
  return { root: p.root, project: join(p.dir, "project.meta.json") }
}

const BROKEN = "{ not json"

const noStdin = async (): Promise<string> => ""
const runAll = (cwd: string, extra: { staged?: boolean; base?: string } = {}) =>
  runTool(compile, { _: [], all: true, ...extra }, noStdin, cwd)

// Компіляція кількох тек і робочих дерев git справжнім ланцюжком команди — бюджет `TOOL_PIPELINE`
describe("compile --all / --staged", TOOL_PIPELINE, () => {
  it("finds a root metadata dir and nested ones", async () => {
    const root = await emptyDir()
    await git(root, "init", "-q")
    for (const d of ["metadata", "apps/a/metadata"]) {
      await mkdir(join(root, d), { recursive: true })
      await writeFile(join(root, d, "project.meta.json"), "{}")
    }
    await git(root, "add", ".")
    expect((await findMetadataDirs(root)).sort()).toEqual([
      "apps/a/metadata",
      "metadata",
    ])
  })

  it("finds metadata dirs outside a git repo, skipping node_modules", async () => {
    const root = await emptyDir()
    for (const d of [
      "metadata",
      "apps/a/metadata",
      "node_modules/x/metadata",
    ]) {
      await mkdir(join(root, d), { recursive: true })
      await writeFile(join(root, d, "project.meta.json"), "{}")
    }
    expect(await findMetadataDirs(root)).toEqual([
      "apps/a/metadata",
      "metadata",
    ])
  })

  it("--all falls back to the FS walk when git is missing; --staged exits 2", async () => {
    const { root } = await gitProject()
    // Порожній PATH: `spawn("git")` дає ENOENT, як на машині без git.
    vi.stubEnv("PATH", "")
    try {
      expect(await findMetadataDirs(root)).toEqual(["metadata"])
      const all = await runAll(root)
      expect(all.exitCode).toBe(0)
      const staged = await runAll(root, { staged: true })
      expect(staged.exitCode).toBe(2)
      expect(staged.stderr).toContain("git is not installed")
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("several dirs: each summary block names its directory", async () => {
    const p = await tmpProject()
    roots.push(p.root)
    const root = p.root
    await cp(p.dir, join(root, "other/metadata"), { recursive: true })
    const r = await runAll(root)
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain("other/metadata:\n")
    expect(r.stdout).toContain("metadata:\n")
    const json = await runTool(
      compile,
      { _: [], all: true, format: "json" },
      noStdin,
      root
    )
    expectClean(
      { diagnostics: JSON.parse(json.stdout) },
      { allow: ["interface.not-shown-yet", "rights.scope-kind-unread"] }
    )
  })

  it("--all with explicit dirs exits 2", async () => {
    const r = await runTool(compile, { _: ["metadata"], all: true })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("--all")
  })

  it("--staged outside a git repo exits 2 with a clear message", async () => {
    const root = await emptyDir()
    await mkdir(join(root, "metadata"))
    await writeFile(join(root, "metadata/project.meta.json"), "{}")
    const r = await runAll(root, { staged: true })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("not a git repository")
  })

  it("--all without metadata prints a note and exits 0", async () => {
    const root = await emptyDir()
    const r = await runAll(root)
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain("no metadata directories found")
  })

  it("--staged checks the index, not the working tree", async () => {
    const { root, project } = await gitProject()
    const clean = await readFile(project, "utf8")

    // Індекс чистий, у робочому дереві зламано.
    await writeFile(project, BROKEN)
    const staged = await stageMetadataDirs(root, ["metadata"])
    try {
      const r = await runTool(compile, { _: staged.dirs })
      expect(r.exitCode).toBe(0)
    } finally {
      await staged.dispose()
    }
    const viaFlag = await runAll(root, { staged: true })
    expect(viaFlag.exitCode).toBe(0)

    // Навпаки: індекс зламано, робоче дерево чисте.
    await git(root, "add", "metadata")
    await writeFile(project, clean)
    const broken = await runAll(root, { staged: true })
    expect(broken.exitCode).toBe(1)
    const working = await runAll(root)
    expect(working.exitCode).toBe(0)
  }, 60_000)

  it("--all and --all --staged scope to the current subdirectory", async () => {
    const { root, project } = await gitProject()
    const sub = join(root, "sub")
    await mkdir(sub)
    await rename(join(root, "metadata"), join(sub, "metadata"))
    // Зламана тека поза `sub/`, але в індексі: на результат впливати не має.
    await mkdir(join(root, "other/metadata"), { recursive: true })
    await writeFile(join(root, "other/metadata/project.meta.json"), BROKEN)
    await git(root, "add", "-A")
    const moved = join(sub, "metadata/project.meta.json")
    const clean = await readFile(moved, "utf8")
    expect(project).not.toBe(moved)

    expect(await findMetadataDirs(sub)).toEqual(["metadata"])
    expect((await findMetadataDirs(root)).sort()).toEqual([
      "other/metadata",
      "sub/metadata",
    ])
    expect((await runAll(sub)).exitCode).toBe(0)
    expect((await runAll(sub, { staged: true })).exitCode).toBe(0)

    // Індекс чистий, робоче дерево зламано.
    await writeFile(moved, BROKEN)
    expect((await runAll(sub, { staged: true })).exitCode).toBe(0)
    expect((await runAll(sub)).exitCode).toBe(1)

    // Навпаки.
    await git(root, "add", "-A")
    await writeFile(moved, clean)
    expect((await runAll(sub, { staged: true })).exitCode).toBe(1)
    expect((await runAll(sub)).exitCode).toBe(0)
  }, 60_000)

  it("pnpm metadata:check --staged runs the real chain", async () => {
    const { root, project } = await gitProject()
    const clean = await readFile(project, "utf8")
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "chain",
        private: true,
        scripts: { "metadata:check": `node ${BIN} compile --all` },
      })
    )
    const run = () =>
      exec("pnpm", ["metadata:check", "--staged"], { cwd: root }).then(
        () => 0,
        (e: { code: number }) => e.code
      )

    await writeFile(project, BROKEN)
    expect(await run()).toBe(0)

    await git(root, "add", "metadata")
    await writeFile(project, clean)
    expect(await run()).toBe(1)
  }, 120_000)
  describe("baseline HEAD for assigned-once fields", () => {
    const CONTRACT = "metadata/catalogs/Contract/Contract.meta.json"

    async function committed() {
      const { root } = await gitProject()
      await git(root, "commit", "-q", "-m", "init")
      return { root, file: join(root, CONTRACT) }
    }
    const relabel = async (file: string) =>
      writeFile(
        file,
        (await readFile(file, "utf8")).replace(
          '"kindLabel": "contract"',
          '"kindLabel": "agreement"'
        )
      )

    it("compile --all in git checks assigned-once fields against HEAD", async () => {
      const { root, file } = await committed()
      expect((await runAll(root)).exitCode).toBe(0)
      await relabel(file)
      const r = await runAll(root)
      expect(r.exitCode).toBe(1)
      expect(r.stdout).toContain("identity.assigned-once-changed")
      expect(r.stderr).toBe("")
    })

    it("compile --all --staged compares the index with HEAD", async () => {
      const { root, file } = await committed()
      const clean = await readFile(file, "utf8")
      await relabel(file)
      // Правка лише в робочому дереві індекс не зачіпає.
      expect((await runAll(root, { staged: true })).exitCode).toBe(0)
      await git(root, "add", "metadata")
      await writeFile(file, clean)
      const r = await runAll(root, { staged: true })
      expect(r.exitCode).toBe(1)
      expect(r.stdout).toContain("identity.assigned-once-changed")
    }, 60_000)

    it("a repo without commits has an empty baseline", async () => {
      const { root, project } = await gitProject()
      expect(await readBaseMetadata(root, "metadata")).toEqual(new Map())
      expect(project).toBeTruthy()
      expect((await runAll(root)).exitCode).toBe(0)
    })

    it("readBaseMetadata keys are relative to the metadata dir", async () => {
      const { root } = await committed()
      const head = await readBaseMetadata(root, "metadata")
      expect(head?.has("project.meta.json")).toBe(true)
      expect(head?.has("catalogs/Contract/Contract.meta.json")).toBe(true)
    })

    it("outside git compile warns that assigned-once fields are not checked", async () => {
      const p = await tmpProject()
      roots.push(p.root)
      expect(await readBaseMetadata(p.root, "metadata")).toBeUndefined()
      const r = await runAll(p.root)
      expect(r.exitCode).toBe(0)
      expect(r.stderr).toContain(
        "assigned-once fields and the content of reports are not checked"
      )
      expect(r.stderr.match(/warning:/g)).toHaveLength(1)
    })
  })

  // Закомічене `HEAD` не відрізняє від бази, тож суддя тут — лише `--base`.
  describe("--base: the common ancestor with another commit", () => {
    type Json = Record<string, unknown>
    type Report = { measures: Json[] }
    const REGISTER = "metadata/accumulation-registers/Stock/Stock.meta.json"
    const REPORT = `metadata/${REPORT_FILE}`
    const EXTRA = uuid(710_001)
    const NEXT = uuid(710_002)
    const LAST = uuid(710_003)

    const commit = async (root: string, message = "step") => {
      await git(root, "add", "-A")
      await git(root, "commit", "-q", "-m", message)
    }
    const edit = async (
      root: string,
      path: string,
      change: (data: Json) => void
    ) => {
      const file = join(root, path)
      const data = JSON.parse(await readFile(file, "utf8")) as Json
      change(data)
      await writeFile(file, JSON.stringify(data))
    }
    /** Показник `extra`; без `patch` — прибрати його. */
    const measure = (root: string, patch?: Json) =>
      edit(root, REPORT, (data) => {
        const report = data as Report
        report.measures = report.measures.filter((m) => m.name !== "extra")
        if (patch === undefined) return
        report.measures.push({
          name: "extra",
          source: "stock",
          resource: "qty",
          value: "receipt",
          ...patch,
        })
      })
    const relabel = (root: string) =>
      edit(root, REGISTER, (data) => {
        data.kindLabel = "other_stock"
      })

    /** `main` зі звітом і гілка `work` від нього. */
    async function branched() {
      const root = await emptyDir()
      await git(root, "init", "-q", "-b", "main")
      await git(root, "config", "user.email", "t@example.com")
      await git(root, "config", "user.name", "t")
      for (const [path, text] of stockReportFiles()) {
        await mkdir(dirname(join(root, "metadata", path)), { recursive: true })
        await writeFile(join(root, "metadata", path), text)
      }
      await measure(root, { id: EXTRA })
      await commit(root, "init")
      await git(root, "checkout", "-q", "-b", "work")
      return root
    }
    const codes = (r: { stdout: string }) =>
      [...r.stdout.matchAll(/ error ([a-z.-]+)/g)].map((m) => m[1]).sort()

    it("sees committed changes that HEAD hides, of fields assigned once and of reports", async () => {
      const root = await branched()
      await relabel(root)
      await measure(root, { id: EXTRA, value: "expense" })
      await commit(root)
      expect(codes(await runAll(root))).toEqual([])
      const r = await runAll(root, { base: "main" })
      expect(r.exitCode).toBe(1)
      expect(codes(r)).toEqual([
        "identity.assigned-once-changed",
        "report.content-changed",
      ])
    })

    it("does not blame a branch for what main changed after it", async () => {
      const root = await branched()
      await git(root, "checkout", "-q", "main")
      await relabel(root)
      await commit(root)
      await git(root, "checkout", "-q", "work")
      await measure(root, { id: EXTRA, title: { en: "Extra" } })
      await commit(root)
      expect(codes(await runAll(root, { base: "main" }))).toEqual([])

      // Злиттєвий коміт, який CI перевіряє в PR: предок — уже вершина main.
      await git(root, "merge", "-q", "--no-edit", "main")
      expect(codes(await runAll(root, { base: "main" }))).toEqual([])
      await measure(root, { id: EXTRA, value: "expense" })
      await commit(root)
      expect(codes(await runAll(root, { base: "main" }))).toEqual([
        "report.content-changed",
      ])
    })

    it("sees an id that came back with other content, though each step was clean", async () => {
      const root = await branched()
      for (const step of [undefined, { id: EXTRA, value: "expense" }]) {
        await measure(root, step)
        expect(codes(await runAll(root))).toEqual([])
        await commit(root)
      }
      expect(codes(await runAll(root, { base: "main" }))).toEqual([
        "report.content-changed",
      ])
    })

    it("accepts a chain of replacements", async () => {
      const root = await branched()
      for (const step of [
        { id: NEXT, value: "expense", replaces: [EXTRA] },
        { id: LAST, value: "closing", replaces: [NEXT, EXTRA] },
      ]) {
        await measure(root, step)
        await commit(root)
      }
      expect(codes(await runAll(root, { base: "main" }))).toEqual([])
    })

    it("judges the index with --staged", async () => {
      const root = await branched()
      await relabel(root)
      await commit(root)
      expect(codes(await runAll(root, { staged: true }))).toEqual([])
      expect(codes(await runAll(root, { staged: true, base: "main" }))).toEqual(
        ["identity.assigned-once-changed"]
      )
    })

    it("warns that a moved directory counts as new", async () => {
      const root = await branched()
      await mkdir(join(root, "app"))
      await git(root, "mv", "metadata", "app/metadata")
      await commit(root)
      const r = await runAll(root, { base: "main" })
      expect(r.exitCode).toBe(0)
      expect(r.stderr).toContain("app/metadata is not in the base commit")
      expect((await runAll(root)).stderr).toBe("")
    })

    it.each<[string, string, (root: string) => Promise<string | void>, string]>(
      [
        ["an empty value", "", async () => {}, "has no value"],
        ["an unknown commit", "nope", async () => {}, 'no commit "nope"'],
        ["a negated commit", "^main", async () => {}, 'no commit "^main"'],
        [
          "a commit of another history",
          "alien",
          async (root) => {
            await git(root, "checkout", "-q", "--orphan", "alien")
            await commit(root)
            await git(root, "checkout", "-q", "work")
          },
          "no common ancestor. Rule",
        ],
        [
          "a shallow clone",
          "origin/main",
          async (root) => {
            await relabel(root)
            await commit(root)
            const clone = await emptyDir()
            await git(clone, "clone", "-q", "--depth=1", `file://${root}`, "c")
            return join(clone, "c")
          },
          "clone is shallow",
        ],
        [
          "a repository without commits",
          "main",
          async (root) => {
            await rm(join(root, ".git"), { recursive: true })
            await git(root, "init", "-q")
            await git(root, "add", "-A")
          },
          "has no commits",
        ],
        [
          "a directory outside git",
          "main",
          (root) => rm(join(root, ".git"), { recursive: true }),
          "not in a Git repository",
        ],
      ]
    )("refuses %s", async (_, base, prepare, text) => {
      const root = await branched()
      const at = (await prepare(root)) ?? root
      const r = await runAll(at, { base })
      expect(r.exitCode).toBe(2)
      expect(r.stderr).toContain("compile.base-unavailable")
      expect(r.stderr).toContain(text)
    })

    it("refuses the index of a directory that is gone from the working tree", async () => {
      const root = await branched()
      await rename(join(root, "metadata"), join(root, "aside"))
      const r = await runAll(root, { staged: true, base: "main" })
      expect(r.exitCode).toBe(2)
      expect(r.stderr).toContain("no directory metadata")
    })

    it("a hook of a linked worktree compares too, though Git sets GIT_DIR there", async () => {
      const root = await branched()
      const linked = join(await emptyDir(), "linked")
      await git(root, "worktree", "add", "-q", "-b", "side", linked)
      const hook = join(root, ".git/hooks/pre-commit")
      const seen = join(linked, "seen")
      await writeFile(
        hook,
        `#!/bin/sh\necho "$GIT_DIR" > "${seen}"\nexec node "${BIN}" compile --all --staged\n`,
        { mode: 0o755 }
      )
      await relabel(linked)
      await git(linked, "add", "metadata")
      await expect(git(linked, "commit", "-m", "step")).rejects.toMatchObject({
        stderr: expect.stringContaining("identity.assigned-once-changed"),
      })
      // Стан, який судимо: Git справді передав хукові `GIT_DIR`.
      expect((await readFile(seen, "utf8")).trim()).not.toBe("")
    })

    it("the command passes the flag on, also without a value", async () => {
      const root = await branched()
      await relabel(root)
      await commit(root)
      const run = (...args: string[]) =>
        exec("node", [BIN, "compile", "--all", ...args], { cwd: root }).then(
          () => 0,
          (e: { code: number }) => e.code
        )
      expect(
        await Promise.all([run(), run("--base", "main"), run("--base")])
      ).toEqual([0, 1, 2])
    })
  })
})
