import { execFile } from "node:child_process"

/** Досить для старту контейнера; виклик, довший за це, — завислий демон. */
const DOCKER_MS = 120_000

/**
 * Runs the docker client with `args` (no shell) and resolves with its stdout.
 * The rejection carries docker's own text: a caller that shows it to a person
 * must know that the text holds no secrets and no row values.
 */
export function docker(
  args: readonly string[],
  o: {
    env?: Readonly<Record<string, string>>
    /** `0` — без межі: образ тягнеться стільки, скільки дозволяє мережа. */
    timeoutMs?: number
    signal?: AbortSignal
  } = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      [...args],
      {
        encoding: "utf8",
        timeout: o.timeoutMs ?? DOCKER_MS,
        killSignal: "SIGKILL",
        signal: o.signal,
        env: { ...process.env, ...o.env },
      },
      (error, stdout, stderr) =>
        error === null
          ? resolve(stdout)
          : reject(
              new Error(`docker ${args[0]}: ${stderr.trim() || error.message}`)
            )
    )
  })
}
