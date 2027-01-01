import { stat } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { defineCommand, type ArgsDef, type CommandDef } from "citty"
import type { CompiledModel } from "simetra/compiler"
import { ATTRIBUTE_CASES } from "simetra/model"
import { DEFAULT_APPLY_TIMEOUTS } from "simetra/schema"
import { checkEnvName, dataResource, parseDataLaunch } from "../io/data"
import { databaseResource } from "../io/database"
import { writeChanges } from "../io/metadata-dir"
import { UsageError } from "../io/usage-error"
import { compileArtifacts } from "../tools/artifacts"
import { toolByName, type Tool } from "../tools/catalog"
import { DEFAULT_DATABASE_URL_ENV } from "../tools/hints"
import { invoke } from "../tools/invoke"
import type { DiffData } from "../tools/database-tools"
import {
  findMetadataDirs,
  readBaseMetadata,
  stageMetadataDirs,
} from "./metadata-dirs"
import { cliInput, takesJsonInput, type CliArgs } from "./input"
import { renderResult } from "./render"

export type { CliArgs } from "./input"

export interface RunResult {
  exitCode: 0 | 1 | 2
  stdout: string
  stderr: string
}

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

const fail = (message: string): RunResult => ({
  exitCode: 2,
  stdout: "",
  stderr: `error: ${message}\n`,
})

function isFormat(v: string): v is "text" | "json" {
  return v === "text" || v === "json"
}

/**
 * Не викликає `process.exit`: код виходу ставить `main.ts`, тож тести
 * проганяють команду в процесі. Рішення про дозвіл, підтвердження й запис
 * приймає `invoke`; тут лише argv → вхід і результат → код та текст. Єдиний
 * запис поза `invoke` — вигляд `compile --out`, що існує лише в CLI.
 */
export async function runTool(
  tool: Tool,
  argv: CliArgs,
  stdin: () => Promise<string> = readStdin,
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): Promise<RunResult> {
  try {
    const format = argv.format ?? "text"
    if (!isFormat(format)) {
      throw new UsageError(
        `Invalid --format "${format}". Expected text or json.`
      )
    }
    // citty пропускає неоголошені прапорці, а перегляд є лише в змін теки
    // метаданих: мовчки проігнорований `--dry-run` разом із `--yes`
    // застосував би план до бази, хоча людина просила лише подивитися
    if (argv["dry-run"] === true) {
      switch (tool.files) {
        case "read":
          throw new UsageError(
            `${tool.name} has no --dry-run: it writes no files. Nothing changed.`
          )
        case "artifact":
          throw new UsageError(
            tool.name === "apply"
              ? "apply has no --dry-run: it writes the database, not files. To run the plan and roll it back, use --rehearse. Nothing changed."
              : `${tool.name} has no --dry-run: it writes only its own file under plans/ and never changes the metadata directory. Nothing changed.`
          )
        case "write":
          break
      }
    }
    const sweep = tool.name === "compile" && argv.all === true
    if (tool.name === "compile" && argv.staged === true && !sweep) {
      throw new UsageError("--staged works only together with --all.")
    }
    if (sweep && argv._.length > 0) {
      throw new UsageError(
        "--all cannot be combined with explicit directories."
      )
    }
    if (sweep && argv.out !== undefined) {
      throw new UsageError("--all cannot be combined with --out.")
    }
    const base = tool.name === "compile" ? argv.base : undefined
    // Змінна події CI буває порожня: повернення до `HEAD` не судило б нічого.
    if (base !== undefined && base.trim() === "") {
      throw new UsageError(
        "compile.base-unavailable: --base has no value. Rule: --base names a commit to compare the metadata with. Fix: pass one, for example --base origin/main; in CI check that the variable is not empty."
      )
    }
    const parsed = sweep
      ? { input: {}, dirs: await findMetadataDirs(cwd) }
      : await cliInput(tool, argv, stdin)
    const { input } = parsed
    // Ім'я змінної — з прапорця запуску, значення — лише із середовища;
    // інструмент без бази середовища не читає. Ім'я перевіряється до
    // будь-якої підказки: рядок підключення замість імені потрапив би в неї
    const databaseEnv = argv["database-url-env"] ?? DEFAULT_DATABASE_URL_ENV
    checkEnvName("--database-url-env", databaseEnv)
    const database =
      tool.database === "none"
        ? undefined
        : databaseResource(env, { url: databaseEnv })
    // Прапорці даних — лише в інструментів з віссю даних (citty інших не
    // оголошує); середовище читає лише такий інструмент
    const launch =
      tool.data === "none"
        ? undefined
        : parseDataLaunch({
            dataUrlEnv: argv["data-url-env"],
            as: argv.as,
            agent: argv.agent,
          })
    const data = launch === undefined ? undefined : dataResource(env, launch)
    let { dirs } = parsed
    const shown = dirs
    // Теки з `--all` відносні до `cwd`, а читання йде від процесу.
    if (sweep) dirs = dirs.map((d) => resolve(cwd, d))
    if (sweep && dirs.length === 0) {
      return {
        exitCode: 0,
        stdout: "no metadata directories found.\n",
        stderr: "",
      }
    }
    // Індексний режим читає копію з тимчасової теки, а показує справжні шляхи.
    let staged: Awaited<ReturnType<typeof stageMetadataDirs>> | undefined
    if (sweep && argv.staged === true) {
      staged = await stageMetadataDirs(cwd, shown)
      dirs = staged.dirs
    }
    try {
      const out = tool.name === "compile" ? argv.out : undefined
      if (out !== undefined) {
        // Усі теки метаданих названі однаково (`metadata`), тож спільного `--out`
        // для кількох не вигадати без колізій.
        if (dirs.length > 1) {
          throw new UsageError("--out accepts exactly one metadata directory.")
        }
        // Створювати вкладений шлях мовчки — ховати помилку в написанні.
        const parent = dirname(resolve(out))
        const isDir = await stat(parent).then(
          (s) => s.isDirectory(),
          () => false
        )
        if (!isDir) {
          throw new UsageError(`--out parent directory not found: ${parent}`)
        }
        const existing = await stat(resolve(out)).catch(() => undefined)
        if (existing !== undefined && !existing.isDirectory()) {
          throw new UsageError(`--out is not a directory: ${out}`)
        }
      }

      const blocks: string[] = []
      const allJson: unknown[] = []
      let failed = false
      let notGit = false
      const absent: string[] = []
      for (const [i, dir] of dirs.entries()) {
        // Базовий стан — від справжньої теки, навіть коли `--staged` читає
        // вміст з тимчасової: репозиторію там немає.
        const baseline =
          tool.name === "compile"
            ? await readBaseMetadata(cwd, shown[i] ?? dir, base)
            : undefined
        if (tool.name === "compile" && baseline === undefined) notGit = true
        if (base !== undefined && baseline?.size === 0) {
          absent.push(shown[i] ?? dir)
        }
        const result = await invoke(tool, input, {
          dir,
          readOnly: false,
          // Людина, що запускає `simetra apply --yes`, і є рішенням про запис
          allowDatabaseWrite: true,
          // Так само із записом даних; права — окремим прапорцем,
          // бо змінюють, хто що може, навіть коли запис даних — рішення людини
          allowDataWrite: true,
          allowRightsWrite: argv["allow-rights-write"] === true,
          fullDatabaseErrors: argv["full-database-errors"] === true,
          ...(data === undefined ? {} : { data }),
          ...(launch === undefined ? {} : { dataEnv: launch.urlEnv }),
          dryRun: argv["dry-run"] === true,
          confirmed: argv.yes === true,
          channel: "cli",
          database,
          databaseEnv,
          env,
          ...(baseline === undefined ? {} : { baseline }),
        })
        if (result.refusal !== undefined) return fail(result.refusal.message)
        // Відмінності звірки — теж код 1: CI чекає порожньої звірки
        failed ||=
          !result.ok ||
          (tool.name === "diff" &&
            (result.data as DiffData | undefined)?.empty !== true)
        const rendered = renderResult(tool, result, {
          dir: shown[i] ?? dir,
          format,
        })
        if (rendered.json !== undefined) allJson.push(...rendered.json)
        // Без назви теки чистий прохід кількох тек не віднести до жодної.
        else {
          blocks.push(
            dirs.length > 1
              ? `${shown[i] ?? dir}:\n${rendered.stdout}`
              : rendered.stdout
          )
        }

        // Артефакти — лише з `--out` і лише з моделі без помилок.
        const model = (result.data as { model?: CompiledModel } | undefined)
          ?.model
        if (out !== undefined && model !== undefined) {
          await writeChanges(out, compileArtifacts(model))
        }
      }
      const stdout =
        tool.name === "compile" && format === "json"
          ? `${JSON.stringify(allJson, null, 2)}\n`
          : `${blocks.join("\n")}\n`
      // Одне попередження на прогін, а не на кожну теку.
      const stderr = [
        ...(notGit
          ? [
              "warning: not a git repository: assigned-once fields and the content of reports are not checked\n",
            ]
          : []),
        // Перенесена тека виглядає новою: без рядка її не судили б мовчки.
        ...absent.map(
          (dir) =>
            `warning: ${dir} is not in the base commit of --base ${base}: all of it counts as new. If the directory was moved, nothing compared its content\n`
        ),
      ].join("")
      return { exitCode: failed ? 1 : 0, stdout, stderr }
    } finally {
      await staged?.dispose()
    }
  } catch (error) {
    if (error instanceof UsageError) return fail(error.message)
    throw error
  }
}

function argsFor(tool: Tool): ArgsDef {
  const args: ArgsDef = {}
  if (tool.name === "compile") {
    args.dirs = {
      type: "positional",
      description: "Metadata directories (default: ./metadata)",
      required: false,
    }
    args.all = {
      type: "boolean",
      default: false,
      description: "Check every metadata directory under the current directory",
    }
    args.staged = {
      type: "boolean",
      default: false,
      description:
        "With --all: check the Git index instead of the working tree",
    }
    args.base = {
      type: "string",
      description:
        "Compare with the common ancestor of this commit and HEAD instead of HEAD, e.g. origin/main (for CI)",
    }
    args.out = {
      type: "string",
      description:
        "Write snapshot.json, desired-state.sql, entities.d.ts, interface-names.d.ts, object-forms.ts, object-modules.server.ts, runtime-catalog.json, client-catalog.json here",
    }
  } else if (tool.name === "explain") {
    args.target = {
      type: "positional",
      description:
        "<Kind>.<Name>, e.g. Document.ServiceAccrual, or <schema>.<function>, e.g. public.post_order (a schema named like a kind, or containing a dot, needs the JSON input of MCP)",
      required: true,
    }
    args.dir = {
      type: "positional",
      description: "Metadata directory (default: ./metadata)",
      required: false,
    }
  } else if (tool.name === "apply") {
    args.plan = {
      type: "positional",
      description: "Plan file written by plan, e.g. plans/initial-….plan.json",
      required: true,
    }
    args.dir = {
      type: "positional",
      description: "Metadata directory (default: ./metadata)",
      required: false,
    }
  } else if (takesJsonInput(tool)) {
    args.json = {
      type: "positional",
      description: "Tool input as JSON, or - to read it from stdin",
      required: false,
    }
    args.dir = {
      type: "positional",
      description: "Metadata directory (default: ./metadata)",
      required: false,
    }
    args.input = {
      type: "string",
      description: "Tool input as JSON (instead of the positional form)",
    }
  } else {
    args.dir = {
      type: "positional",
      description: "Metadata directory (default: ./metadata)",
      required: false,
    }
  }
  if (tool.name === "introspect") {
    args.schemas = {
      type: "string",
      description:
        "Comma-separated schemas to read (required for a directory without project.meta.json)",
    }
    args["project-name"] = {
      type: "string",
      description: "Name of a new project",
    }
    args["attribute-case"] = {
      type: "enum",
      options: [...ATTRIBUTE_CASES],
      description: "Attribute case of a new project",
    }
  }
  if (tool.name === "diff") {
    args.tables = {
      type: "string",
      description: "Comma-separated tables to compare: schema.table or table",
    }
  }
  if (tool.name === "apply") {
    args["plan-hash"] = {
      type: "string",
      description: "planHash of the reviewed plan (printed by plan)",
    }
    args.allow = {
      type: "string",
      description:
        "Comma-separated plan items to permit, as the plan prints them after `needs allow:`: step ids (s1,s2), drift and the permission items, loss: items as a group rehearsal prints them (a name with a comma only via MCP)",
    }
    args.rehearse = {
      type: "boolean",
      default: false,
      description:
        "Run the plan and roll back; still takes the plan's locks. A plan that moves a table group runs on a temporary copy of the database, made in Docker on this machine; the database itself is only read. Do not change its schema while it is copied: ALTER TABLE waits for the copy, and queries wait behind it",
    }
    args["copy-url-env"] = {
      type: "string",
      description:
        "With --rehearse of a table group: environment variable with the address of your own copy. Without it simetra makes the copy, and the snapshot needs a direct or session-mode connection, not a transaction-mode pooler",
    }
    args["lock-timeout-ms"] = {
      type: "string",
      description: `lock_timeout of the apply transaction (default ${DEFAULT_APPLY_TIMEOUTS.lockTimeoutMs})`,
    }
    args["statement-timeout-ms"] = {
      type: "string",
      description: `statement_timeout of the apply transaction (default ${DEFAULT_APPLY_TIMEOUTS.statementTimeoutMs})`,
    }
  }
  if (tool.name === "roles") {
    args["dev-passwords"] = {
      type: "boolean",
      default: false,
      description:
        "A database on this machine only: set the passwords of the login roles this run creates from SIMETRA_OWNER_DEV_PASSWORD, SIMETRA_AUTH_DEV_PASSWORD, SIMETRA_RUNTIME_DEV_PASSWORD and SIMETRA_SIGNALS_DEV_PASSWORD",
    }
  }
  if (tool.database !== "none") {
    args["database-url-env"] = {
      type: "string",
      description: `Environment variable with the connection string (default: ${DEFAULT_DATABASE_URL_ENV})`,
    }
  }
  if (tool.data !== "none") {
    args["data-url-env"] = {
      type: "string",
      description:
        "Environment variable with the connection string of the runtime login role to the development database",
    }
    args.as = {
      type: "string",
      description:
        "UUID of the user the command acts as, with that user's rights",
    }
    args.agent = {
      type: "string",
      description:
        "UUID of the agent, recorded as the act claim; it grants no rights",
    }
    args["full-database-errors"] = {
      type: "boolean",
      default: false,
      description:
        "Print the full cause of a database error (it may quote row values) to stderr; it never enters the result",
    }
  }
  if (tool.data === "write") {
    args["allow-rights-write"] = {
      type: "boolean",
      default: false,
      description:
        "Write rights catalogs and create scope roots whose creator receives a role",
    }
  }
  if (tool.files === "write") {
    args["dry-run"] = {
      type: "boolean",
      default: false,
      description: "Report the changes without writing them",
    }
  }
  if (tool.destructive) {
    args.yes = {
      type: "boolean",
      default: false,
      description: "Confirm a destructive change",
    }
  }
  args.format = {
    type: "enum",
    options: ["text", "json"],
    default: "text",
    description: "Output format",
  }
  return args
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined

/** Типізований перелік полів: citty для динамічних `args` типів не дає. */
export function toCliArgs(
  args: { _: string[] } & Record<string, unknown>
): CliArgs {
  return {
    _: args._,
    input: str(args.input),
    out: str(args.out),
    format: str(args.format),
    "dry-run": args["dry-run"] === true,
    yes: args.yes === true,
    all: args.all === true,
    staged: args.staged === true,
    // Без значення citty дає не рядок: відмовити має команда, а не змовчати.
    ...(args.base === undefined ? {} : { base: str(args.base) ?? "" }),
    schemas: str(args.schemas),
    tables: str(args.tables),
    "project-name": str(args["project-name"]),
    "attribute-case": str(args["attribute-case"]),
    "database-url-env": str(args["database-url-env"]),
    "plan-hash": str(args["plan-hash"]),
    allow: str(args.allow),
    rehearse: args.rehearse === true,
    "copy-url-env": str(args["copy-url-env"]),
    "dev-passwords": args["dev-passwords"] === true,
    "lock-timeout-ms": str(args["lock-timeout-ms"]),
    "statement-timeout-ms": str(args["statement-timeout-ms"]),
    "data-url-env": str(args["data-url-env"]),
    as: str(args.as),
    agent: str(args.agent),
    "allow-rights-write": args["allow-rights-write"] === true,
    "full-database-errors": args["full-database-errors"] === true,
  }
}

/** Підкоманда з запису каталогу: опис, прапорці й дозволи беруться з нього. */
export function toolCommand(tool: Tool): CommandDef<ArgsDef> {
  return defineCommand({
    meta: { name: tool.name, description: tool.description },
    args: argsFor(tool),
    async run({ args }) {
      // citty віддає в `args._` усі позиційні, а не лише названі.
      const result = await runTool(tool, toCliArgs(args))
      process.stdout.write(result.stdout)
      process.stderr.write(result.stderr)
      process.exitCode = result.exitCode
    },
  })
}

/** Для лінивої реєстрації в `main.ts`: команда будується лише на виклик. */
export function commandByName(name: string): CommandDef<ArgsDef> {
  const tool = toolByName(name)
  if (tool === undefined) throw new Error(`unknown tool: ${name}`)
  return toolCommand(tool)
}
