// Типи для імпорту з TS-тестів: скрипт лишається .mjs без збірки, бо команди
// стека кличуть його до `pnpm install`.
import type { ChildProcess, SpawnOptions } from "node:child_process"
import type { PostgresStack } from "./db-stack-index.mjs"

type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess

type SignalSource = {
  on(event: string, listener: (signal: NodeJS.Signals) => void): unknown
  off(event: string, listener: (signal: NodeJS.Signals) => void): unknown
}

export function withStackLock(
  path: string,
  fn: () => Promise<void>,
  name?: string
): Promise<void>

/** Lock file of the Supabase stack: the same file the DB-run guard takes. */
export const SUPABASE_LOCK_PATH: string

/** Identity of the stack of the command: `SIMETRA_STACK` read at call time, 1 when unset; throws on an invalid value. */
export function currentStack(): PostgresStack

/** Lock file name of the postgres stack (default: the one of `SIMETRA_STACK`). */
export function postgresLockFile(stack?: PostgresStack): string

/** Lock file of the postgres stack: in `/tmp` whatever `TMPDIR` is. */
export function postgresLockPath(stack?: PostgresStack): string

/** Env variable that names the held stack lock to the children of the script. */
export const STACK_LOCK_ENV: string

/** Argv of `docker compose exec … psql`; holds no password (it goes through stdin). */
export const POSTGRES_PSQL_ARGS: readonly string[]

/** Argv and environment of the Better Auth step; the DSN is only in `env`. */
export function betterAuthCommand(secrets: Record<string, string>): {
  args: string[]
  env: Record<string, string>
}

/** Address of the postgres stack of `SIMETRA_STACK` for `user`; `database` defaults to `simetra`. */
export function stackUrl(
  user: string,
  password: string,
  database?: string
): string

/** Input of `roles supabase`: `supabase/roles.sql`, then the dev password of `simetra_signals` by `\set`. */
export function rolesSupabaseInput(): string

/** Dev passwords of the Simetra login roles (`login-secrets.env`) by variable name. */
export function loginSecrets(): Record<string, string>

/** Runs a child in its own process group; resolves with its exit code. */
export function runChild(
  command: string,
  args: readonly string[],
  opts?: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    input?: string
    onStdout?: (chunk: string) => void
    signals?: SignalSource
    killAfterMs?: number
    groupGoneAfterKillMs?: number
  },
  spawnFn?: SpawnFn
): Promise<number>

/** sha256 of the files of `docker/postgres/**` and `docker/postgres-stack/**` (or of the same directories under `root`). */
export function stackFilesHash(root?: string): string

/** StoredKey and ServerKey (base64) of a SCRAM-SHA-256 verifier. */
export function scramKeys(
  password: string,
  salt: string,
  iterations: number
): { storedKey: string; serverKey: string }

/** Whether a `pg_authid.rolpassword` value is a SCRAM verifier of `password`. */
export function passwordMatches(verifier: string, password: string): boolean

/** Starts the postgres stack; the caller holds the stack lock. */
export function startPostgres(options?: {
  spawnFn?: SpawnFn
  signals?: SignalSource
  noBuild?: boolean
  cleanupTimeoutMs?: number
}): Promise<void>

/** Stops the postgres stack (`down --remove-orphans`, with `--volumes` when asked); the caller holds the stack lock. */
export function stopPostgres(options?: {
  spawnFn?: SpawnFn
  signals?: SignalSource
  volumes?: boolean
}): Promise<void>

/** Codes of the refusals of `start postgres` on a running stack (`error.code`). */
export const STACK_REFUSAL: {
  readonly unlabelled: string
  readonly differs: string
  readonly serverVersion: string
}

/** Server version named by the tag of the stack image in `compose.yaml`. */
export function imageTagVersion(): string

/** Throws a `STACK_REFUSAL.serverVersion` error when the reported version differs. */
export function assertServerVersion(reported: string, expected: string): void
