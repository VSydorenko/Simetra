// Копія цілі для репетиції групи (спека промоції §8.4): тимчасова, яку робить
// платформа, або власна розробника. Щойно адреса відома, шлях для обох один.
import type { Diagnostic } from "simetra/compiler"
import {
  checkCopy,
  holdCopyProbe,
  readPlanTarget,
  type PlanArtifact,
} from "simetra/schema"
import type { OmittedSetting } from "../copy/snapshot"
import { checkEnvName } from "../io/data"
import {
  databaseResource,
  failureDiagnostics,
  withDatabase,
  type DatabaseOutcome,
} from "../io/database"
import { UsageError } from "../io/usage-error"
import { fromEngine } from "./database-tools"
import type { DatabaseResource, ToolContext } from "./types"

/** What the output tells about the copy of a group rehearsal. */
export type ApplyCopy =
  | {
      source: "temporary"
      /** How long the copy took to make, in milliseconds. */
      ms: number
      /** Settings of the target the copy does not have; names only. */
      omittedSettings: readonly OmittedSetting[]
    }
  | { source: "own" }

/** A copy that passed every check; the caller closes it. */
export interface RehearsalCopy {
  resource: DatabaseResource
  about: ApplyCopy
  warnings: readonly Diagnostic[]
  close(): Promise<void>
}

type Opened =
  { ok: true; copy: RehearsalCopy } | { ok: false; diagnostics: Diagnostic[] }

/** Власна копія зі змінної: значення далі йде лише в драйвер. */
function ownCopy(env: ToolContext["env"], name: string): RehearsalCopy {
  const resource = databaseResource({ ...env }, { url: name })
  if (resource === undefined)
    throw new UsageError(
      `The environment variable ${name} is not set, and --copy-url-env (copyUrlEnv in MCP) names it as the address of your copy. Rule: it takes the name of a variable that holds a connection string, set where simetra starts. Fix: set ${name}, or leave the option out: the rehearsal then makes a temporary copy itself. Nothing changed.`
    )
  return {
    resource: named(resource, `the copy in ${name}`),
    about: { source: "own" },
    warnings: [],
    close: () => Promise.resolve(),
  }
}

/** Помилка копії мусить назвати копію, а не її адресу чи ціль. */
const named = (
  resource: DatabaseResource,
  describe: string
): DatabaseResource => ({
  describe,
  connect: async () => ({ ...(await resource.connect()), describe }),
})

/** Refuses a name that is not one of a variable: the value would be a secret. */
export const checkCopyEnv = (name: string): void =>
  checkEnvName("--copy-url-env (copyUrlEnv in MCP)", name)

/**
 * Opens the copy for the rehearsal of a group plan: reads the target, makes a
 * temporary copy or takes the one in `copyUrlEnv`, and judges either by the
 * same list of differences. Writes nothing to the target. On a refusal no copy
 * is left. `signal` removes the temporary copy at any moment, the rehearsal
 * included.
 */
export async function openRehearsalCopy(o: {
  database: DatabaseResource
  env: ToolContext["env"]
  artifact: PlanArtifact
  copyUrlEnv: string | undefined
  signal: AbortSignal | undefined
}): Promise<Opened> {
  const { database, artifact, copyUrlEnv, signal } = o
  const own = copyUrlEnv === undefined ? undefined : ownCopy(o.env, copyUrlEnv)
  const { createApplyDatabase } = await import("../schema-engine")
  const reader = createApplyDatabase({ readOnly: true })
  const read = await withDatabase(database, "apply", (db) =>
    reader.transaction(db.target, "rollback", (tx) =>
      readPlanTarget(tx, artifact)
    )
  )
  if (!read.ok) return { ok: false, diagnostics: failureDiagnostics(read) }
  if (!read.value.ok)
    return { ok: false, diagnostics: read.value.diagnostics.map(fromEngine) }
  const { facts } = read.value

  const made =
    own === undefined
      ? await temporaryCopy(database, artifact, signal)
      : { ok: true as const, copy: own }
  if (!made.ok) return made
  const { copy } = made
  let good = false
  try {
    const outcome = await withDatabase(database, "apply", (db) =>
      reader.transaction(db.target, "rollback", async (held) => {
        const key = await holdCopyProbe(held)
        // Межа помилок копії — своя: інакше її збій назвав би адресу цілі
        return withDatabase(copy.resource, "apply", (c) =>
          reader.transaction(c.target, "rollback", (tx) =>
            checkCopy(tx, artifact, facts, {
              key,
              temporary: copy.about.source === "temporary",
            })
          )
        )
      })
    )
    const judged: DatabaseOutcome<Awaited<ReturnType<typeof checkCopy>>> =
      outcome.ok ? outcome.value : outcome
    const diagnostics = judged.ok
      ? judged.value.map(fromEngine)
      : failureDiagnostics(judged)
    if (diagnostics.length > 0)
      return { ok: false, diagnostics: [...copy.warnings, ...diagnostics] }
    good = true
    return { ok: true, copy }
  } finally {
    if (!good) await copy.close()
  }
}

async function temporaryCopy(
  database: DatabaseResource,
  artifact: PlanArtifact,
  signal: AbortSignal | undefined
): Promise<Opened> {
  // Модуль тягне `pg`: його вантажить лише виклик, що робить копію
  const [{ copyTarget }, { CopyServerRefused }, { createApplyDatabase }] =
    await Promise.all([
      import("../copy/snapshot"),
      import("../copy/server"),
      import("../schema-engine"),
    ])
  const { target } = await database.connect()
  const start = performance.now()
  try {
    const { url, omittedSettings, warnings, close } = await copyTarget({
      target: target.url,
      scope: artifact.scope,
      writer: createApplyDatabase({ readOnly: false }),
      signal,
    })
    // Готову копію скасований виклик теж не тримає: репетиція на ній обірветься
    signal?.addEventListener("abort", () => void close(), { once: true })
    const describe = "the temporary copy"
    return {
      ok: true,
      copy: {
        resource: {
          describe,
          connect: () => Promise.resolve({ target: { url }, describe }),
        },
        about: {
          source: "temporary",
          ms: Math.round(performance.now() - start),
          omittedSettings,
        },
        warnings,
        close,
      },
    }
  } catch (error) {
    if (error instanceof CopyServerRefused)
      return { ok: false, diagnostics: [error.diagnostic] }
    throw error
  }
}
