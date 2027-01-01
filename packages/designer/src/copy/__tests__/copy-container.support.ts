import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { expect } from "vitest"
import { runContainerLabels } from "../../../../simetra/test/db/external"
import { runTag } from "../../../../simetra/test/support"

/** Сервер зникає за частки секунди; межа — запас на завантажену машину. */
const GONE_MS = 10_000

/** Лише stdout: у stderr docker пише й поступ завантаження образу. */
export const docker = async (...args: string[]) =>
  (await promisify(execFile)("docker", args)).stdout

// Кожен старт має власну мітку: оракул і прибирання бачать лише свій
// контейнер, а мітки прогону показують його сторожеві стека
const ATTEMPT = "simetra-copy-test"
const attempts: string[] = []
export function labelled() {
  const attempt = randomUUID()
  attempts.push(attempt)
  const labels = Object.fromEntries(
    runContainerLabels(runTag())
      .filter((arg) => arg !== "--label")
      .map((arg) => arg.split("=", 2) as [string, string])
  )
  return { attempt, labels: { ...labels, [ATTEMPT]: attempt } }
}

export const containersOf = async (attempt: string) =>
  (
    await docker(
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      `label=${ATTEMPT}=${attempt}`
    )
  )
    .split("\n")
    .filter((id) => id !== "")

/** Єдиний контейнер спроби і його том; без них перевірка зникнення порожня. */
export async function runningCopy(attempt: string) {
  const ids = await containersOf(attempt)
  expect(ids).toHaveLength(1)
  const volume = await docker(
    "inspect",
    "--format",
    "{{range .Mounts}}{{.Name}}{{end}}",
    ids[0]!
  )
  expect(volume.trim()).toMatch(/^[0-9a-f]{64}$/)
  return { id: ids[0]!, volume: volume.trim() }
}

export async function expectGone(attempt: string, volume: string) {
  const until = Date.now() + GONE_MS
  while ((await containersOf(attempt)).length > 0 && Date.now() < until)
    await delay(100)
  expect(await containersOf(attempt)).toEqual([])
  expect(await docker("volume", "ls", "-q", "--filter", `name=${volume}`)).toBe(
    ""
  )
}

// Червоний тест чи мутація не лишає контейнера: лише свої, за точним id
export async function removeCopies() {
  for (const attempt of attempts)
    for (const id of await containersOf(attempt))
      await docker("rm", "-f", "-v", id)
}
