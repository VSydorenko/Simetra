import { spawn } from "node:child_process"
import { mkdtemp, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { isMetadataFile } from "../io/metadata-dir"
import { UsageError } from "../io/usage-error"

const PROJECT_FILE = "project.meta.json"

interface GitResult {
  status: number
  stdout: string
  stderr: string
}

/**
 * Репозиторій визначає сама тека. Хук у зв'язаному робочому дереві дістає від
 * Git `GIT_DIR`, і тоді Git вважає коренем поточну теку: шляхи бази не збіглися
 * б з теками, і порівняння мовчки не було б. `GIT_INDEX_FILE` лишається: хук
 * `git commit <файли>` перевіряє саме той індекс.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  return env
}

function git(cwd: string, args: string[], input?: string): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: gitEnv() })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on("data", (c: Buffer) => out.push(c))
    child.stderr.on("data", (c: Buffer) => err.push(c))
    child.on("error", (error) =>
      reject(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new UsageError("git is not installed or not on PATH")
          : error
      )
    )
    child.on("close", (status) =>
      resolve({
        status: status ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      })
    )
    child.stdin.on("error", () => undefined)
    child.stdin.end(input)
  })
}

async function isGitRepo(cwd: string): Promise<boolean> {
  return (await git(cwd, ["rev-parse", "--is-inside-work-tree"])).status === 0
}

const nulList = (s: string): string[] => s.split("\0").filter(Boolean)

/** Обхід без Git: у `node_modules` і `.git` не спускаємось — метаданих проєкту там немає. */
async function walk(cwd: string, rel = ""): Promise<string[]> {
  const entries = await readdir(join(cwd, rel), { withFileTypes: true })
  const found: string[] = []
  if (
    rel !== "" &&
    basename(rel).endsWith("metadata") &&
    entries.some((e) => e.isFile() && e.name === PROJECT_FILE)
  ) {
    found.push(rel)
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === "node_modules" || e.name === ".git") {
      continue
    }
    found.push(...(await walk(cwd, rel === "" ? e.name : `${rel}/${e.name}`)))
  }
  return found.sort()
}

/**
 * Теки метаданих у поточній теці й нижче: у Git — відстежені `*metadata/project.meta.json`
 * (pathspec `*` перетинає `/`, тож збігаються корінь і вкладені теки); поза
 * Git — обхід файлової системи.
 */
export async function findMetadataDirs(cwd: string): Promise<string[]> {
  // Без бінарника git `--all` (без `--staged`) працює як поза репозиторієм:
  // перевірці метаданих Git не потрібен, потрібен лише `--staged`.
  const inGit = await isGitRepo(cwd).catch((error: unknown) => {
    if (error instanceof UsageError) return false
    throw error
  })
  if (!inGit) return walk(cwd)
  const r = await git(cwd, [
    "ls-files",
    "-z",
    "--",
    `*metadata/${PROJECT_FILE}`,
  ])
  if (r.status !== 0) throw new UsageError(r.stderr.trim())
  return nulList(r.stdout).map((f) => dirname(f))
}

/**
 * Вміст індексу Git для зазначених тек у тимчасовій теці: pre-commit перевіряє
 * те, що буде закомічено, а не робоче дерево. Поза Git індексу немає.
 */
export async function stageMetadataDirs(
  cwd: string,
  dirs: string[]
): Promise<{ root: string; dirs: string[]; dispose(): Promise<void> }> {
  if (!(await isGitRepo(cwd))) {
    throw new UsageError(`--staged: not a git repository: ${cwd}`)
  }
  // `ls-files` дає шляхи від cwd, а `checkout-index --prefix` пише від кореня
  // репо: тому йдемо через повні імена й запускаємо checkout-index з кореня.
  const top = await git(cwd, ["rev-parse", "--show-toplevel", "--show-prefix"])
  if (top.status !== 0) throw new UsageError(top.stderr.trim())
  const [toplevel = cwd, prefix = ""] = top.stdout.split("\n")
  const root = await mkdtemp(join(tmpdir(), "simetra-staged-"))
  const dispose = () => rm(root, { recursive: true, force: true })
  try {
    const list = await git(cwd, [
      "ls-files",
      "-z",
      "--cached",
      "--full-name",
      "--",
      ...dirs,
    ])
    if (list.status !== 0) throw new UsageError(list.stderr.trim())
    // Префікс мусить закінчуватись слешем; список іде через stdin (ліміт аргументів).
    const files = nulList(list.stdout)
    const out = await git(
      toplevel,
      ["checkout-index", `--prefix=${root}/`, "-z", "--stdin"],
      files.length > 0 ? files.join("\0") + "\0" : ""
    )
    if (out.status !== 0) throw new UsageError(out.stderr.trim())
  } catch (error) {
    await dispose()
    throw error
  }
  return { root, dirs: dirs.map((d) => join(root, prefix, d)), dispose }
}

/**
 * Один запуск `git cat-file --batch` на всі блоби: формат відповіді —
 * `<sha> blob <size>\n<content>\n`, тож розбираємо за довжиною в байтах.
 */
async function readBlobs(cwd: string, shas: string[]): Promise<string[]> {
  const out = await new Promise<Buffer>((res, rej) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd, env: gitEnv() })
    const chunks: Buffer[] = []
    child.stdout.on("data", (c: Buffer) => chunks.push(c))
    child.on("error", rej)
    child.on("close", (status) =>
      status === 0
        ? res(Buffer.concat(chunks))
        : rej(new UsageError("git cat-file failed"))
    )
    child.stdin.on("error", () => undefined)
    child.stdin.end(shas.map((s) => `${s}\n`).join(""))
  })
  const texts: string[] = []
  let at = 0
  for (const sha of shas) {
    const eol = out.indexOf(0x0a, at)
    const header = out.subarray(at, eol).toString("utf8").split(" ")
    if (header[0] !== sha || header[1] !== "blob") {
      throw new UsageError(`git cat-file: unexpected object ${sha}`)
    }
    const size = Number(header[2])
    texts.push(out.subarray(eol + 1, eol + 1 + size).toString("utf8"))
    at = eol + 1 + size + 1
  }
  return texts
}

const refusedBase = (problem: string, fix: string) =>
  new UsageError(
    `compile.base-unavailable: ${problem} Rule: --base names a commit that shares history with HEAD, and the metadata are compared with their nearest common ancestor. Fix: ${fix}`
  )

/**
 * Спільний предок названого коміту й `HEAD`: зміни, що з'явились у базовій
 * гілці пізніше, гілка не робила. Предків кілька (гілки зливали навхрест) — git
 * дає один із них. Порівняти нема з чим — відмова: без неї прапорець мовчки
 * нічого не судив би.
 */
async function commonAncestor(at: string, base: string): Promise<string> {
  const commitOf = async (name: string) => {
    const found = await git(at, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${name}^{commit}`,
    ])
    const sha = found.stdout.trim()
    // `^main` для git — теж вираз, але не коміт.
    return found.status === 0 && !sha.startsWith("^") ? sha : undefined
  }
  const head = await commitOf("HEAD")
  if (head === undefined) {
    throw refusedBase(
      "The repository has no commits.",
      "run without --base until the first commit."
    )
  }
  const commit = await commitOf(base)
  if (commit !== undefined) {
    const found = await git(at, ["merge-base", commit, head])
    if (found.status === 0) return found.stdout.trim()
    if (found.status !== 1) throw new UsageError(found.stderr.trim())
  }
  const shallow = await git(at, ["rev-parse", "--is-shallow-repository"])
  if (shallow.stdout.trim() === "true") {
    throw refusedBase(
      `This clone is shallow and has no common ancestor of "${base}" and HEAD.`,
      "fetch the whole history of every branch: `fetch-depth: 0` of actions/checkout in GitHub Actions, elsewhere `git fetch --unshallow origin '+refs/heads/*:refs/remotes/origin/*'`."
    )
  }
  throw commit === undefined
    ? refusedBase(
        `Git knows no commit "${base}".`,
        "check the name and fetch every branch: `git fetch origin '+refs/heads/*:refs/remotes/origin/*'`, then for example `--base origin/main`. A commit that a force push removed cannot be fetched: name the branch instead."
      )
    : refusedBase(
        `"${base}" and HEAD have no common ancestor.`,
        "name the branch this one started from."
      )
}

/**
 * Базовий стан теки метаданих, з яким компілятор порівнює призначене раз і
 * зміст звітів: її вміст у `HEAD`, а з `base` — у спільному предку `base` і
 * `HEAD`. `undefined` — поза git (перевірки немає); порожня мапа — коміту ще
 * немає або теки в ньому немає (усе нове). Ключі — шляхи відносно теки, як у
 * `readMetadataDir`.
 */
export async function readBaseMetadata(
  cwd: string,
  dir: string,
  base?: string
): Promise<ReadonlyMap<string, string> | undefined> {
  // Git запускаємо з самої теки: вона може лежати поза репозиторієм `cwd`
  // (явний шлях), а префікс від кореня репо тоді дає сам git.
  const at = resolve(cwd, dir)
  if (
    !(await stat(at).then(
      (s) => s.isDirectory(),
      () => false
    ))
  ) {
    if (base === undefined) return undefined
    throw refusedBase(
      `There is no directory ${dir} in the working tree.`,
      "restore the directory, or name the one that exists."
    )
  }
  const inGit = await isGitRepo(at).catch((error: unknown) => {
    if (error instanceof UsageError) return false
    throw error
  })
  if (!inGit) {
    if (base === undefined) return undefined
    throw refusedBase(
      `${dir} is not in a Git repository, or git is not on PATH.`,
      "run in a clone of the repository, or without --base."
    )
  }
  const commit = base === undefined ? "HEAD" : await commonAncestor(at, base)
  const top = await git(at, ["rev-parse", "--show-prefix"])
  if (top.status !== 0) throw new UsageError(top.stderr.trim())
  // `--full-name` дає шляхи від кореня репо, тож префікс теки — той самий.
  const prefix = top.stdout.trim().replace(/\/$/, "")
  const tree = await git(at, [
    "ls-tree",
    "-r",
    "-z",
    "--full-name",
    commit,
    "--",
    ".",
  ])
  if (tree.status !== 0) {
    // Без коміту `HEAD` не існує; будь-яка інша причина — справжня помилка.
    const head = await git(at, ["rev-parse", "--verify", "-q", "HEAD"])
    if (head.status !== 0) return new Map()
    throw new UsageError(tree.stderr.trim())
  }
  const entries: { key: string; sha: string }[] = []
  for (const record of nulList(tree.stdout)) {
    const tab = record.indexOf("\t")
    const [, type, sha] = record.slice(0, tab).split(" ")
    const path = record.slice(tab + 1)
    if (type !== "blob" || sha === undefined) continue
    const key = prefix === "" ? path : path.slice(prefix.length + 1)
    // Ті самі файли, що й у `readMetadataDir`: решта теки компілятора не стосується.
    if (!isMetadataFile(key)) continue
    entries.push({ key, sha })
  }
  const texts =
    entries.length === 0
      ? []
      : await readBlobs(
          at,
          entries.map((e) => e.sha)
        )
  return new Map(entries.map((e, i) => [e.key, texts[i] ?? ""]))
}
