// Збірка шаблону з tarball-ів: копія `template/` у тимчасовій теці поза
// репо, `simetra` і `@simetrajs/designer` — із tarball-ів, які побачить реєстр
// (`pnpm pack` бере поля `publishConfig`), решта — з реєстру. Пресет —
// `node-server`. Потребує свіжого `pnpm build:packages`.
import { execFile } from "node:child_process"
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { afterAll, describe, expect, it } from "vitest"
import {
  consumerEnv,
  installTemplate,
  packWorkspace,
  removeTemps,
} from "../../designer/test/packaging/support"
import { REPO } from "./template-copy"

const exec = promisify(execFile)

afterAll(removeTemps)

/**
 * Проєкт зі шаблону, встановлений із tarball-ів: один на файл, бо установка —
 * найдовший крок. Збірка й пілот `init` ділять його; файли йдуть послідовно
 * (`fileParallelism: false`).
 */
let installed: Promise<string> | undefined
function template(): Promise<string> {
  installed ??= packWorkspace().then(installTemplate)
  return installed
}

describe("template build from tarballs", () => {
  it("builds on node-server with simetra and the designer from tarballs", async () => {
    const dir = await template()
    const manifestPath = join(dir, "package.json")
    const env = consumerEnv()

    // `simetra` у дереві — з tarball-а, а не посилання на workspace репо
    const installed = await realpath(join(dir, "node_modules/simetra"))
    expect(installed.startsWith(REPO)).toBe(false)
    const packed = JSON.parse(
      await readFile(join(installed, "package.json"), "utf8")
    ) as { exports: Record<string, { import?: string }> }
    expect(packed.exports["./server"]?.import).toBe("./dist/server/index.js")

    const vite = join(
      dirname(createRequire(manifestPath).resolve("vite/package.json")),
      "bin/vite.js"
    )
    await exec(process.execPath, [vite, "build"], {
      cwd: dir,
      env: { ...env, NODE_ENV: "production" },
      maxBuffer: 64 * 1024 * 1024,
    })

    const nitro = JSON.parse(
      await readFile(join(dir, ".output/nitro.json"), "utf8")
    ) as { preset: string; serverEntry: string }
    expect(nitro.preset).toBe("node-server")
    // Вхід сервера справді є: збірка не обмежилась записом `nitro.json`
    expect(
      (await stat(join(dir, ".output", nitro.serverEntry))).size
    ).toBeGreaterThan(0)

    // Стилі платформи з tarball-а потрапили у збірку клієнта (ADR-0196)
    const assets = join(dir, ".output/public/assets")
    const styles = await Promise.all(
      (await readdir(assets))
        .filter((name) => name.endsWith(".css"))
        .map((name) => readFile(join(assets, name), "utf8"))
    )
    expect(styles.join("")).toContain(".simetra-virtual__slot{")
    // На браузері без `light-dark()` кольори тримає лише зниження у збірці
    // (ADR-0196). Друга перевірка — щоб CSS без теми не пройшов
    expect(styles.join("")).not.toContain("light-dark(")
    expect(styles.join("")).toContain("--lightningcss-light")
  })

  // Пілот `init` у реальному проєкті, а не лише в гейті пакування (платформна
  // спека §11): проєкт зі шаблону з tarball-ів, `init`, потім `init --check`
  it("init links the skills into node_modules and init --check is green", async () => {
    const dir = await template()
    const bin = join(dir, "node_modules/.bin/simetra")
    const env = consumerEnv()
    await exec(bin, ["init"], { cwd: dir, env })
    // Код виходу 0 — `exec` кидає на ненульовому
    await exec(bin, ["init", "--check"], { cwd: dir, env })

    const packed = join(
      await realpath(join(dir, "node_modules/@simetrajs/designer")),
      "skills"
    )
    // Шлях через `node_modules`, а не через `.pnpm`: посилання переживає
    // оновлення пакета (спека designer §4.2)
    expect(packed.startsWith(REPO)).toBe(false)
    const skills = await readdir(packed)
    expect(skills.length).toBeGreaterThan(0)
    for (const name of skills) {
      const link = join(dir, ".claude/skills", name)
      expect(await readlink(link)).toBe(
        `../../node_modules/@simetrajs/designer/skills/${name}`
      )
      await expect(readFile(join(link, "SKILL.md"), "utf8")).resolves.toContain(
        `name: ${name}`
      )
    }
  })
})
