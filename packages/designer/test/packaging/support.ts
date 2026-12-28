import { execFile } from "node:child_process"
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import pg from "pg"
import { stackUrl } from "../../../../scripts/db-stack.mjs"
import { runObjectPatterns, runTag } from "../../../simetra/test/db/connection"
import { dropTestDatabase } from "../../../simetra/test/db/drop-database"
import { setup } from "../../../simetra/test/db/stack-guard"

export const exec = promisify(execFile)

export const REPO = resolve(import.meta.dirname, "../../../..")

/** Шаблон застосунку, який копіює `create-simetra-app`. */
export const TEMPLATE = join(REPO, "packages/create-simetra-app/template")

const temps: string[] = []

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** Прибирає tarball-и й проєкти споживача цього прогону. */
export async function removeTemps(): Promise<void> {
  await Promise.all(
    temps.splice(0).map((d) => rm(d, { recursive: true, force: true }))
  )
}

const PACKAGES = {
  simetra: join(REPO, "packages/simetra"),
  designer: join(REPO, "packages/designer"),
} as const

/**
 * Tarball-и обох пакетів так, як їх побачить реєстр: `pnpm pack` переписує
 * `workspace:*` на версію і бере поля `publishConfig`, тож гейт перевіряє
 * рівно те, що поїде в публікацію, а не робочу копію.
 */
export async function packWorkspace(): Promise<{
  simetra: string
  designer: string
}> {
  // Публікація пакує один раз і ганяє гейт на цих самих байтах, які потім
  // піде публікувати окремий job: без перепакування, бо друге пакування могло б
  // дати інші байти, ніж ті, що перевірено
  const prepacked = process.env.SIMETRA_PACKED_DIR
  const out = prepacked ?? (await tempDir("simetra-pack-"))
  if (!prepacked) {
    for (const dir of Object.values(PACKAGES)) {
      await exec("pnpm", ["pack", "--pack-destination", out], { cwd: dir })
    }
  }
  const tarballs = await readdir(out)
  const find = (prefix: string): string => {
    const name = tarballs.find(
      (f) => f.startsWith(prefix) && f.endsWith(".tgz")
    )
    if (!name) throw new Error(`no ${prefix}*.tgz in ${out}`)
    return join(out, name)
  }
  return { simetra: find("simetra-"), designer: find("simetrajs-designer-") }
}

export async function readPackedManifest(
  tarball: string
): Promise<Record<string, unknown>> {
  const { stdout } = await exec("tar", [
    "-xOzf",
    tarball,
    "package/package.json",
  ])
  return JSON.parse(stdout) as Record<string, unknown>
}

export async function listPackedFiles(tarball: string): Promise<string[]> {
  const { stdout } = await exec("tar", ["-tzf", tarball])
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((f) => f.replace(/^package\//, ""))
}

/**
 * Що споживач має понад tarball-и: залежності з реєстру (peer-и `simetra`,
 * стек host-а) і власні файли (вхід бандлера). Файли генеруються в
 * тимчасовій теці: з імпортами `vite` чи `@tanstack/*` (router, start) у дереві designer вони
 * зламали б його `typecheck` і `lint`.
 */
export interface ConsumerHost {
  dependencies?: Record<string, string>
  /**
   * Рішення pnpm 11 про скрипти збірки залежностей споживача: без рішення
   * `pnpm install` падає з `ERR_PNPM_IGNORED_BUILDS` (напр. `protobufjs` у
   * `centrifuge`). Репо тримає те саме в `pnpm-workspace.yaml`.
   */
  allowBuilds?: Record<string, boolean>
  files?: Record<string, string>
}

/**
 * `npm install` у проєкті споживача; `packages` — що додати понад його
 * маніфест. Без скриптів життєвого циклу: гейт іде і в job публікації з
 * `id-token: write`, а дерево залежностей споживача — з реєстру.
 *
 * Сторонні версії — випущені щонайменше добу тому: щойно випущену реєстр уже
 * називає, а архіву ще не віддає, і гейт падав би не через наш код. pnpm 11
 * чекає добу сам (`minimumReleaseAge`).
 */
export async function npmInstall(
  dir: string,
  packages: string[] = []
): Promise<void> {
  const before = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  await exec(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `--before=${before}`,
      ...packages,
    ],
    { cwd: dir }
  )
}

/**
 * Тимчасовий проєкт споживача поза репо (у `os.tmpdir()`), тож ні npm, ні pnpm
 * не бачать workspace репо. `npm` перевіряє розкладку `node_modules` без
 * симлінків, `pnpm` — ізольовану розкладку `.pnpm`, у якій пакет видно лише
 * крізь симлінк. Залежність designer на `simetra` ведеться в той самий
 * tarball — до першої публікації цієї версії в реєстрі немає: npm — полем
 * `overrides`, pnpm 11 — `overrides` у `pnpm-workspace.yaml` (поле `pnpm` у
 * `package.json` він не читає, а `$`-посилання вважає застарілим).
 */
export async function installConsumer(
  tarballs: string[],
  manager: "npm" | "pnpm" = "npm",
  host: ConsumerHost = {}
): Promise<string> {
  const dir = await tempDir("simetra-consumer-")
  for (const [file, content] of Object.entries(host.files ?? {})) {
    await mkdir(dirname(join(dir, file)), { recursive: true })
    await writeFile(join(dir, file), content)
  }
  const dependencies: Record<string, string> = { ...host.dependencies }
  for (const tarball of tarballs) {
    const manifest = await readPackedManifest(tarball)
    dependencies[manifest.name as string] = `file:${tarball}`
  }
  const manifest: Record<string, unknown> = {
    private: true,
    type: "module",
    dependencies,
  }
  if (manager === "npm") {
    manifest.overrides =
      "simetra" in dependencies ? { simetra: "$simetra" } : {}
  } else if ("simetra" in dependencies) {
    const builds = Object.entries(host.allowBuilds ?? {})
      .map(([name, allowed]) => `  ${JSON.stringify(name)}: ${allowed}\n`)
      .join("")
    await writeFile(
      join(dir, "pnpm-workspace.yaml"),
      `overrides:\n  simetra: ${JSON.stringify(dependencies.simetra)}\n` +
        (builds === "" ? "" : `allowBuilds:\n${builds}`)
    )
  }
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest))
  if (manager === "npm") {
    await npmInstall(dir)
  } else {
    await exec("pnpm", ["install"], { cwd: dir, env: consumerEnv() })
  }
  return dir
}

// Гейт запускає `pnpm --filter … test:packaging`, і pnpm передає дочірнім
// процесам свої `npm_config_*` і `pnpm_config_*` (теку workspace,
// налаштування репо). pnpm споживача мусить читати лише налаштування його
// власного кореня; `PNPM_HOME` — машинне, не репо, тож лишається
export function consumerEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(npm_|pnpm_(?!home$))/i.test(k)
    )
  )
}

/**
 * Проєкт зі шаблону, встановлений із tarball-ів: копія `template/` у
 * тимчасовій теці поза репо, `simetra` і `@simetrajs/designer` — із
 * tarball-ів, решта — з реєстру. Це єдина трансформація шаблону: збірка з
 * tarball-ів і гейт копії беруть саме її, тож гейт перевіряє той самий
 * проєкт, що збирається. Копія не бере залежностей, виходу збірки й `.env*`
 * робочого дерева: інакше проєкт ішов би на чужих модулях чи на базі
 * розробника, а не на тому, що отримає споживач.
 */
export async function installTemplate(tarballs: {
  simetra: string
  designer: string
}): Promise<string> {
  const dir = await tempDir("simetra-template-")
  await cp(TEMPLATE, dir, {
    recursive: true,
    filter: (source) =>
      !/\/(node_modules|dist|\.output|\.nitro|\.tanstack|\.env[^/]*)$/.test(
        source
      ),
  })

  const manifestPath = join(dir, "package.json")
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    dependencies: Record<string, string>
    devDependencies: Record<string, string>
  }
  manifest.dependencies.simetra = `file:${tarballs.simetra}`
  manifest.devDependencies["@simetrajs/designer"] = `file:${tarballs.designer}`
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2))

  // Налаштування репо, що впливають на збірку (обхід #8139: нижня межа
  // Rolldown і Vite), без списку пакетів workspace; `simetra` — і для
  // залежності designer на нього, якої в реєстрі ще немає
  const workspace = (await readFile(join(REPO, "pnpm-workspace.yaml"), "utf8"))
    .replace(/^packages:\n(?: {2}- .*\n)+/m, "")
    .replace(
      /^overrides:\n/m,
      `overrides:\n  simetra: "file:${tarballs.simetra}"\n`
    )
  // Без `protobufjs: false` установка споживача падає з
  // `ERR_PNPM_IGNORED_BUILDS` (centrifuge тягне protobufjs): запис у
  // робочу область сценарію має зберегти правило, а не лише файл
  if (!/^allowBuilds:\n(?: {2}\S.*\n)*? {2}protobufjs: false$/m.test(workspace))
    throw new Error(
      "the workspace of the template copy lost `allowBuilds: protobufjs: false` of the repo pnpm-workspace.yaml"
    )
  await writeFile(join(dir, "pnpm-workspace.yaml"), workspace)

  await exec("pnpm", ["install", "--no-frozen-lockfile"], {
    cwd: dir,
    env: consumerEnv(),
    maxBuffer: 64 * 1024 * 1024,
  })
  return dir
}

/**
 * Копія tarball-а з іншою версією і правкою вмісту — так гейт імітує
 * оновлення пакета, не публікуючи його. Корінь архіву — `package/`, як у
 * `npm pack`.
 */
export async function repackWithVersion(
  tarball: string,
  version: string,
  edit: (dir: string) => Promise<void>
): Promise<string> {
  const work = await tempDir("simetra-repack-")
  await exec("tar", ["-xzf", tarball, "-C", work])
  const pkg = join(work, "package")
  const manifestPath = join(pkg, "package.json")
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<
    string,
    unknown
  >
  manifest.version = version
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n")
  await edit(pkg)
  const out = join(work, `repacked-${version}.tgz`)
  await exec("tar", ["-czf", out, "-C", work, "package"])
  return out
}

/**
 * Фізичні корені кожного пакета серед id модулів бандла: шлях до останнього
 * `node_modules/<пакет>/`. Ізольована розкладка pnpm кладе пакет у
 * `node_modules/.pnpm/<ім'я>@<версія>[_<peer-и>]/node_modules/<пакет>/`, тож
 * дві версії чи два набори peer-ів одного пакета — два різні корені, тобто
 * два екземпляри його стану на рівні модуля.
 */
export function packageRoots(
  moduleIds: string[],
  packages: string[]
): Record<string, string[]> {
  const roots: Record<string, string[]> = {}
  for (const pkg of packages) {
    const escaped = pkg.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
    // Жадібне `.*` бере останнє входження: вкладений `node_modules` — це
    // корінь вкладеної копії, а не того пакета, що її містить
    const pattern = new RegExp(`^(.*/node_modules/${escaped})/`)
    const found = new Set<string>()
    for (const id of moduleIds) {
      // Віртуальні модулі Rolldown мають префікс `\0`, а запит — суфікс `?…`
      const match = pattern.exec(id.replace(/^\0/, "").split("?")[0])
      if (match) found.add(match[1])
    }
    roots[pkg] = [...found].sort()
  }
  return roots
}

/** Запит суперкористувачем до бази обслуговування стека postgres прогону. */
export async function stackAdmin(sql: string): Promise<pg.QueryResultRow[]> {
  const client = new pg.Client({
    connectionString: stackUrl("postgres", "postgres", "postgres"),
  })
  await client.connect()
  try {
    return (await client.query(sql)).rows
  } finally {
    await client.end()
  }
}

/** Бази з тегом цього прогону, за абеткою. */
export async function runDatabases(): Promise<string[]> {
  const pattern = runObjectPatterns(runTag()).databases
  return (await stackAdmin("SELECT datname FROM pg_database ORDER BY 1"))
    .map((r) => r.datname as string)
    .filter((name) => pattern.test(name))
}

/**
 * Сторож пулу для файлу пакування, якому потрібна база: вільний стек
 * postgres, тег прогону в env (дочірні процеси успадковують його в
 * `PGAPPNAME`) і звірка стека наприкінці. Звільнення спершу видаляє бази
 * лише свого тегу — дочірній процес, убитий тайм-аутом, не дійде до свого
 * прибирання, — а чужі лишки називає звірка сторожа.
 */
export async function guardStack(): Promise<() => Promise<void>> {
  const release = await setup()
  return async () => {
    try {
      for (const name of await runDatabases()) {
        await stackAdmin(
          `ALTER DATABASE "${name}" WITH IS_TEMPLATE false ALLOW_CONNECTIONS true`
        )
        await dropTestDatabase({ query: stackAdmin }, name)
      }
    } finally {
      await release()
    }
  }
}
