import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  utimes,
} from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "citty"
import { afterEach, describe, expect, it } from "vitest"
import { initArgs, runInit } from "../commands/init"
import { applyInit, InitApplyError, planInit } from "../init/plan"
import { initProject, PKG, projectTree, put } from "./helpers/init-project"

const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  // Послідовно й у зворотному порядку: права кореня відновлюються до видалення
  for (const d of disposers.splice(0).reverse()) await d()
})

async function project(options?: Parameters<typeof initProject>[0]) {
  const p = await initProject(options)
  disposers.push(p.dispose)
  return p.root
}

// Аргументи розбирає сам citty з оголошення команди: так тест бачить ті самі
// ключі (зокрема camelCase-аліаси й невідомі прапорці), що й справжній запуск
const run = (root: string, ...raw: string[]) =>
  runInit(parseArgs(raw, initArgs), root, "linux")

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false
  )

const LINKS = [".agents/skills/a", ".claude/skills/a"]

describe("simetra init", () => {
  it("init creates links and the default config", async () => {
    const root = await project()
    const result = await run(root)
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    for (const l of LINKS) {
      expect(await readFile(join(root, l, "SKILL.md"), "utf8")).toBe("# a")
    }
    const config = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"))
    expect(config.mcpServers.simetra.args).toEqual([
      `${PKG}/dist/main.js`,
      "mcp",
    ])
    for (const absent of [".vscode", ".cursor", ".codex"]) {
      expect(await exists(join(root, absent))).toBe(false)
    }
    expect(result.stdout).toContain(
      `link .claude/skills/a -> ../../${PKG}/skills/a`
    )
    expect(result.stdout).toContain("write .mcp.json")
    expect(result.stdout).toContain("--read-only")
    expect(result.stdout).toContain("npx simetra compile --all --staged")
  })

  it("second init changes nothing", async () => {
    const root = await project()
    await run(root)
    await utimes(join(root, ".mcp.json"), 0, 0)
    const inodes = await Promise.all(
      LINKS.map(async (l) => (await lstat(join(root, l))).ino)
    )
    const result = await run(root)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("Nothing to change")
    expect(result.stdout).not.toMatch(/^(link|relink|remove|write) /m)
    expect((await stat(join(root, ".mcp.json"))).mtimeMs).toBe(0)
    for (const [i, l] of LINKS.entries()) {
      expect((await lstat(join(root, l))).ino).toBe(inodes[i])
    }
  })

  it("--check is green after init and red on drift", async () => {
    const root = await project()
    await run(root)
    const green = await run(root, "--check")
    expect(green).toMatchObject({ exitCode: 0, stderr: "" })
    await rm(join(root, ".claude/skills/a"))
    const before = await projectTree(root)
    const red = await run(root, "--check")
    expect(red.exitCode).toBe(1)
    expect(red.stdout).toContain(".claude/skills/a")
    expect(await projectTree(root)).toEqual(before)
  })

  it("--check prints neither the read-only hint nor the pre-commit line", async () => {
    const root = await project()
    const result = await run(root, "--check")
    expect(result.stdout).not.toContain("--read-only")
    expect(result.stdout).not.toContain("compile --all --staged")
  })

  it("--check is red when a selected config lacks the entry", async () => {
    const root = await project()
    await run(root)
    const result = await run(root, "--check", "--agents", "claude,cursor")
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain(".cursor/mcp.json")
    expect(await exists(join(root, ".cursor"))).toBe(false)
  })

  it("--check with a refusal exits 2", async () => {
    const root = await project()
    await put(root, ".mcp.json", "// comment\n{}")
    const result = await run(root, "--check")
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain("error: .mcp.json: invalid-json")
  })

  it("--dry-run writes nothing", async () => {
    const root = await project()
    const result = await run(root, "--dry-run")
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("link .agents/skills/a")
    expect(result.stdout).toContain("write .mcp.json")
    for (const absent of [".claude", ".agents", ".mcp.json"]) {
      expect(await exists(join(root, absent))).toBe(false)
    }
  })

  it("refuses and writes nothing", async () => {
    const root = await project()
    await put(root, ".vscode/mcp.json", "{ // comment\n}")
    const result = await run(root, "--agents", "claude,vscode")
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain("error: .vscode/mcp.json: invalid-json")
    expect(result.stdout).toBe("")
    expect(await projectTree(root)).toEqual([".vscode", ".vscode/mcp.json"])
  })

  it("aliased skill dirs init cleanly", async () => {
    const root = await project()
    await mkdir(join(root, ".claude"))
    await symlink("../.agents/skills", join(root, ".claude/skills"), "dir")
    expect(await run(root)).toMatchObject({ exitCode: 0, stderr: "" })
    for (const l of LINKS) {
      expect(await readFile(join(root, l, "SKILL.md"), "utf8")).toBe("# a")
    }
    const again = await run(root)
    expect(again.exitCode).toBe(0)
    expect(again.stdout).toContain("Nothing to change")
  })

  it("fails outside a project", async () => {
    const root = await project({ installed: false })
    const result = await run(root)
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain("@simetrajs/designer is not installed")
    expect(await projectTree(root)).toEqual([])
  })

  it.each([
    { raw: ["--agents", "claude,emacs"], names: "emacs" },
    { raw: ["--agents", ""], names: "--agents has an empty item" },
    { raw: ["--agents", "claude,"], names: "--agents has an empty item" },
    { raw: ["--agent", "codex"], names: "--agent\n" },
    { raw: ["metadata", "extra"], names: '"extra"' },
    { raw: ["--check", "--dry-run"], names: "--check" },
  ])(
    "rejects bad arguments before looking for the package: $raw",
    async ({ raw, names }) => {
      const root = await project({ installed: false })
      const result = await run(root, ...raw)
      expect(result.exitCode).toBe(2)
      expect(result.stderr).toContain(names)
      expect(result.stderr).not.toContain("not installed")
    }
  )

  it("removes an own orphan link on disk", async () => {
    const root = await project()
    await mkdir(join(root, ".claude/skills"), { recursive: true })
    await symlink(`../../${PKG}/skills/old`, join(root, ".claude/skills/old"))
    const result = await run(root)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("remove .claude/skills/old")
    await expect(lstat(join(root, ".claude/skills/old"))).rejects.toMatchObject(
      { code: "ENOENT" }
    )
    expect((await run(root, "--check")).exitCode).toBe(0)
  })

  it("does not touch AGENTS.md or CLAUDE.md", async () => {
    const root = await project()
    const text = { "AGENTS.md": "# agents\n", "CLAUDE.md": "@AGENTS.md\n" }
    for (const [name, content] of Object.entries(text)) {
      await put(root, name, content)
    }
    expect((await run(root)).exitCode).toBe(0)
    for (const [name, content] of Object.entries(text)) {
      expect(await readFile(join(root, name), "utf8")).toBe(content)
    }
  })

  it.each([
    {
      name: "own stale link",
      setup: (root: string) =>
        symlink(
          `../../../elsewhere/${PKG}/skills/a`,
          join(root, ".claude/skills/a")
        ),
    },
    {
      // Так git на Windows без `core.symlinks` розгортає закомічений симлінк
      name: "file with the link target",
      setup: (root: string) =>
        put(root, ".claude/skills/a", `../../${PKG}/skills/a`),
    },
  ])("relinks $name", async ({ setup }) => {
    const root = await project()
    await mkdir(join(root, ".claude/skills"), { recursive: true })
    await setup(root)
    const result = await run(root)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("relink .claude/skills/a")
    const path = join(root, ".claude/skills/a")
    // Windows віддає ціль із зворотними скісними рисками
    expect((await readlink(path)).replaceAll("\\", "/")).toBe(
      `../../${PKG}/skills/a`
    )
    expect(await readFile(join(path, "SKILL.md"), "utf8")).toBe("# a")
    expect((await run(root, "--check")).exitCode).toBe(0)
  })

  it("follows an ancestor symlink to the config directory", async () => {
    const root = await project()
    await mkdir(join(root, "real-vscode"))
    await symlink("real-vscode", join(root, ".vscode"), "dir")
    const result = await run(root, "--agents", "vscode")
    expect(result).toMatchObject({ exitCode: 0, stderr: "" })
    const config = JSON.parse(
      await readFile(join(root, "real-vscode/mcp.json"), "utf8")
    )
    expect(config.servers.simetra.command).toBe("node")
    expect((await lstat(join(root, ".vscode"))).isSymbolicLink()).toBe(true)
  })

  it("names the action path of a file-system error while applying", async () => {
    const root = await project()
    const plan = await planInit(
      root,
      join(root, "metadata"),
      ["claude"],
      "linux"
    )
    // Файл на місці теки між планом і застосуванням — гонка з іншим процесом;
    // помилка не залежить від прав, тож тест чесний і під root
    await put(root, ".agents", "not a dir")
    const error = await applyInit(plan, "linux").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InitApplyError)
    expect(error).toMatchObject({
      path: join(root, ".agents/skills/a"),
      code: "ENOTDIR",
    })
  })

  // Між планом і застосуванням на місці власного лінка опинилося чуже: план
  // ще каже «видалити», але застосування перевіряє власність на диску
  it.each([
    { name: "orphan", rel: "old", own: `../../${PKG}/skills/old`, via: "dir" },
    {
      name: "stale",
      rel: "a",
      own: `../../../elsewhere/${PKG}/skills/a`,
      via: "link",
    },
  ])("does not delete a $name link replaced since the plan", async (c) => {
    const root = await project()
    const path = join(root, ".claude/skills", c.rel)
    await mkdir(join(root, ".claude/skills"), { recursive: true })
    await symlink(c.own, path)
    const plan = await planInit(
      root,
      join(root, "metadata"),
      ["claude"],
      "linux"
    )
    expect(plan.actions).toContainEqual(expect.objectContaining({ path }))
    await rm(path)
    if (c.via === "dir") await mkdir(path)
    else await symlink("../../vendor/a", path)
    const error = await applyInit(plan, "linux").catch((e: unknown) => e)
    expect(error).toMatchObject({ path, code: "changed-since-plan" })
    expect(error).toBeInstanceOf(InitApplyError)
    const kept = await lstat(path)
    expect(c.via === "dir" ? kept.isDirectory() : kept.isSymbolicLink()).toBe(
      true
    )
  })

  it("writes a config atomically and leaves no temp file", async () => {
    const root = await project()
    await put(root, ".mcp.json", '{ "mcpServers": {} }\n')
    await chmod(join(root, ".mcp.json"), 0o600)
    const { ino } = await stat(join(root, ".mcp.json"))
    expect((await run(root)).exitCode).toBe(0)
    // Новий inode — файл підмінено `rename`, а не переписано на місці
    expect((await stat(join(root, ".mcp.json"))).ino).not.toBe(ino)
    const config = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"))
    expect(config.mcpServers.simetra.command).toBe("node")
    // Режими доступу — лише POSIX: на Windows `chmod` їх не міняє
    if (process.platform !== "win32")
      expect((await stat(join(root, ".mcp.json"))).mode & 0o777).toBe(0o600)
    expect((await readdir(root)).filter((n) => n.endsWith(".tmp"))).toEqual([])
  })

  it("removes the temp file when the config write fails", async () => {
    const root = await project()
    const plan = await planInit(
      root,
      join(root, "metadata"),
      ["claude"],
      "linux"
    )
    // Тека на місці конфігу між планом і застосуванням: `rename` падає
    await mkdir(join(root, ".mcp.json"))
    const error = await applyInit(plan, "linux").catch((e: unknown) => e)
    expect(error).toMatchObject({ path: join(root, ".mcp.json") })
    expect((await readdir(root)).filter((n) => n.endsWith(".tmp"))).toEqual([])
  })

  it("writes through a config symlink and keeps the link", async () => {
    const root = await project()
    await put(root, "real.json", "{}\n")
    await symlink("real.json", join(root, ".mcp.json"))
    expect((await run(root)).exitCode).toBe(0)
    expect((await lstat(join(root, ".mcp.json"))).isSymbolicLink()).toBe(true)
    const config = JSON.parse(await readFile(join(root, "real.json"), "utf8"))
    expect(config.mcpServers.simetra.command).toBe("node")
  })

  // Корінь агента над проєктом (спека designer §4.2): пакет шукається від теки метаданих,
  // а лінки й конфіги пишуться в корінь, і тека метаданих іде в `args`
  // відносно нього. Обидві форми виклику дають той самий результат.
  it.each([
    { from: "app", raw: ["--root", ".."] },
    { from: "", raw: ["app/metadata"] },
  ])(
    "writes agent files into a root above the project: $raw",
    async ({ from, raw }) => {
      const root = await project({ app: "app" })
      await mkdir(join(root, "app/metadata"))
      const result = await runInit(
        parseArgs(raw, initArgs),
        join(root, from),
        "linux"
      )
      expect(result).toMatchObject({ exitCode: 0, stderr: "" })
      for (const l of LINKS) {
        expect(await readFile(join(root, l, "SKILL.md"), "utf8")).toBe("# a")
        // Windows зберігає ціль симлінка зі зворотними скісними рисками,
        // хоч `init` пише POSIX-форму (як у тесті «relinks»)
        expect((await readlink(join(root, l))).replaceAll("\\", "/")).toBe(
          `../../app/${PKG}/skills/a`
        )
      }
      const config = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"))
      expect(config.mcpServers.simetra.args).toEqual([
        `app/${PKG}/dist/main.js`,
        "mcp",
        "app/metadata",
      ])
      expect(await exists(join(root, "app/.mcp.json"))).toBe(false)
      expect(await exists(join(root, "app/.claude"))).toBe(false)
      const check = await runInit(
        parseArgs([...raw, "--check"], initArgs),
        join(root, from),
        "linux"
      )
      expect(check.exitCode).toBe(0)
    }
  )

  it("refuses a named metadata directory that does not exist", async () => {
    const root = await project()
    const result = await run(root, "metadta")
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain(
      "metadata directory metadta is not a directory"
    )
    expect(await projectTree(root)).toEqual([])
  })

  it("refuses a root that is not a directory", async () => {
    const root = await project()
    const result = await run(root, "--root", "missing")
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain("--root missing is not a directory")
    expect(await projectTree(root)).toEqual([])
  })

  // root обходить права теки, тож під ним запис не впаде; мапінг помилки
  // застосування на код 2 інакше перевіряти через `runInit` нічим
  // На Windows `chmod` не забороняє запису в теку, тож і там тест пропущено
  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "reports a file-system error while applying with code 2",
    async () => {
      const root = await project()
      // Корінь лише для читання: план чистий, а перший же запис падає
      await chmod(root, 0o555)
      disposers.push(() => chmod(root, 0o755))
      const result = await run(root)
      expect(result.exitCode).toBe(2)
      expect(result.stderr).toMatch(/^error: \.agents\/skills\/a: EACCES$/m)
    }
  )
})
