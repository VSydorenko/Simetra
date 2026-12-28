import { readFile } from "node:fs/promises"
import { S3 } from "@aws-sdk/client-s3"
import { defineCommand } from "citty"
import pg from "pg"
import {
  createCommandRuntime,
  fileStorageConfig,
  FileStorageConfigError,
  fromPgPool,
  fromS3Client,
  s3ClientOptions,
  type CommandRuntime,
  type FileStorageConfig,
  type FileStore,
} from "simetra/server"
import type { RunResult } from "../cli/command"
import { DEFAULT_DATABASE_URL_ENV } from "../tools/hints"

// Команди оператора над сховищем файлів (`pnpm files:bind`, `pnpm
// files:reconcile` шаблону): тут, а не в скриптах шаблону, бо лише CLI
// вантажить вихідники `simetra` у монорепо (`bin/simetra.mjs` реєструє tsx).
// Імпорти статичні: тест дочірнім процесом доводить, що весь шлях вантажиться.
// DSN — лише зі змінної: argv видно в `ps`.

/** Runtime methods the file commands call. */
export type FilesRuntime = Pick<
  CommandRuntime,
  "bindFileStore" | "reconcileFiles"
>

/** Ports of the file commands; tests replace them. */
export interface FilesPorts {
  /** Opens the command runtime over `dsn`; `close` ends its pool. */
  open(
    dsn: string,
    catalog: unknown
  ): Promise<{ runtime: FilesRuntime; close: () => Promise<void> }>
  /** The `FileStore` over the bucket of `config`. */
  store(config: FileStorageConfig): FileStore
}

const defaultPorts: FilesPorts = {
  async open(dsn, catalog) {
    const pool = new pg.Pool({ connectionString: dsn, max: 2 })
    try {
      const runtime = await createCommandRuntime({
        database: fromPgPool(pool),
        catalog,
        // Команда оператора не виконує подій об'єктів: коду застосунку тут немає.
        objectModules: "none",
      })
      return { runtime, close: () => pool.end() }
    } catch (error) {
      await pool.end()
      throw error
    }
  },
  store: (config) =>
    fromS3Client(new S3(s3ClientOptions(config)), config.bucket),
}

/** A refusal before the runtime opens: the message and its exit code. */
class FilesRefusal extends Error {
  constructor(
    readonly exitCode: 1 | 2,
    message: string
  ) {
    super(message)
  }
}

const S3_VARIABLES =
  "SIMETRA_S3_ENDPOINT, SIMETRA_S3_BUCKET, SIMETRA_S3_ACCESS_KEY_ID, SIMETRA_S3_SECRET_ACCESS_KEY and SIMETRA_S3_REGION"

/**
 * Розбір T3; `undefined` без жодної змінної. Відмова розбору — `FilesRefusal`
 * з тим самим кодом, що на старті сервера.
 */
function storageOf(env: NodeJS.ProcessEnv): FileStorageConfig | undefined {
  try {
    return fileStorageConfig(env)
  } catch (error) {
    if (error instanceof FileStorageConfigError)
      throw new FilesRefusal(1, error.message)
    throw error
  }
}

function notConfigured(script: string): FilesRefusal {
  return new FilesRefusal(
    1,
    `No file storage is configured: no SIMETRA_S3_* variable is set, and ${script} acts on the S3 bucket. Set ${S3_VARIABLES} (pnpm db:dev up --files writes them into .env.dev). (files-not-configured)`
  )
}

function databaseUrl(env: NodeJS.ProcessEnv): string {
  const dsn = env[DEFAULT_DATABASE_URL_ENV] ?? ""
  if (dsn === "")
    throw new FilesRefusal(
      2,
      `${DEFAULT_DATABASE_URL_ENV} is not set: the file commands run under the runtime login role, like the server. Set it to the DSN of simetra_runtime; pnpm files:bind and pnpm files:reconcile pass SIMETRA_RUNTIME_DATABASE_URL, which pnpm db:dev up writes into .env.dev. (files-runtime-url-missing)`
    )
  return dsn
}

async function readCatalog(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown
  } catch (error) {
    throw new FilesRefusal(
      2,
      `cannot read the runtime catalog ${path} (${error instanceof Error ? error.message : String(error)}): the file commands open the runtime over the compiled catalog. Pass the path of generated/runtime-catalog.json, and run pnpm generate first if it is missing. (files-catalog-unreadable)`
    )
  }
}

/** Відмова чи збій рантайму — рядок stderr із назвою команди й код виходу. */
function failed(command: string, error: unknown, stderr = ""): RunResult {
  const message = error instanceof Error ? error.message : String(error)
  return {
    exitCode: error instanceof FilesRefusal ? error.exitCode : 1,
    stdout: "",
    stderr: `${stderr}simetra ${command}: ${message}\n`,
  }
}

/**
 * `simetra files-bind`: the first binding of the bucket to this database
 * (`bindFileStore`). Never calls `process.exit`: tests run it in process.
 * With `ifConfigured` and no `SIMETRA_S3_*` variable it binds nothing and
 * exits 0.
 */
export async function runFilesBind(
  o: { catalogPath: string; ifConfigured: boolean },
  env: NodeJS.ProcessEnv,
  ports: FilesPorts = defaultPorts
): Promise<RunResult> {
  try {
    // Сховище — до DSN і каталогу: `db:setup` без S3 не вимагає ні того, ні іншого
    const config = storageOf(env)
    if (config === undefined) {
      if (o.ifConfigured)
        return {
          exitCode: 0,
          stdout:
            "simetra files-bind: no file storage is configured, nothing bound\n",
          stderr: "",
        }
      throw notConfigured("pnpm files:bind")
    }
    const dsn = databaseUrl(env)
    const catalog = await readCatalog(o.catalogPath)
    const { runtime, close } = await ports.open(dsn, catalog)
    try {
      await runtime.bindFileStore(ports.store(config))
    } finally {
      await close()
    }
    return {
      exitCode: 0,
      stdout: "simetra files-bind: the bucket is bound to this database\n",
      stderr: "",
    }
  } catch (error) {
    return failed("files-bind", error)
  }
}

/**
 * `simetra files-reconcile`: reconciles the bucket with the database
 * (`reconcileFiles`). The `ReconcileReport` goes to stdout as JSON, the
 * reconciliation log entries to stderr; a refused run exits 1 with
 * `files-reconcile-refused`.
 */
export async function runFilesReconcile(
  o: { catalogPath: string },
  env: NodeJS.ProcessEnv,
  ports: FilesPorts = defaultPorts
): Promise<RunResult> {
  let log = ""
  try {
    const config = storageOf(env)
    if (config === undefined) throw notConfigured("pnpm files:reconcile")
    const dsn = databaseUrl(env)
    const catalog = await readCatalog(o.catalogPath)
    const { runtime, close } = await ports.open(dsn, catalog)
    let report
    try {
      report = await runtime.reconcileFiles(ports.store(config), {
        log: (entry) => {
          log += `${JSON.stringify(entry)}\n`
        },
      })
    } finally {
      await close()
    }
    const stdout = `${JSON.stringify(report, null, 2)}\n`
    if (report.refused !== null)
      return {
        exitCode: 1,
        stdout,
        stderr: `${log}simetra files-reconcile: the run deleted nothing on purpose (${report.refused}). Reconciliation refuses when the bucket may not match this database, for example on a standby or a foreign bucket. Fix the cause named in the log above (bind the bucket with pnpm files:bind, run on the primary) and run it again. (files-reconcile-refused)\n`,
      }
    return { exitCode: 0, stdout, stderr: log }
  } catch (error) {
    return failed("files-reconcile", error, log)
  }
}

const CATALOG_ARG = {
  type: "positional",
  description:
    "Path to the compiled runtime catalog (generated/runtime-catalog.json)",
  required: true,
} as const

const write = (result: RunResult) => {
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  process.exitCode = result.exitCode
}

export const filesBindCommand = defineCommand({
  meta: {
    name: "files-bind",
    description: `Bind the S3 bucket of the SIMETRA_S3_* variables to the database of ${DEFAULT_DATABASE_URL_ENV} (writes the marker only into an empty bucket; a repeat is a no-op)`,
  },
  args: {
    catalog: CATALOG_ARG,
    "if-configured": {
      type: "boolean",
      description:
        "Exit 0 and bind nothing when no SIMETRA_S3_* variable is set",
    },
  },
  async run({ args }) {
    write(
      await runFilesBind(
        {
          catalogPath: args.catalog,
          ifConfigured: args["if-configured"] === true,
        },
        process.env
      )
    )
  },
})

export const filesReconcileCommand = defineCommand({
  meta: {
    name: "files-reconcile",
    description: `Reconcile the S3 bucket of the SIMETRA_S3_* variables with the database of ${DEFAULT_DATABASE_URL_ENV}: deletes orphaned bytes, prints the report as JSON`,
  },
  args: { catalog: CATALOG_ARG },
  async run({ args }) {
    write(await runFilesReconcile({ catalogPath: args.catalog }, process.env))
  },
})
