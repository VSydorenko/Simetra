import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createTestMailbox } from "../testing/mailbox"

// Формат скриньки — рядки JSON `{ to, subject, text, at }` (спека тестового
// входу §2), як їх пише `template/src/server/mail-file.ts`
let dir: string
let file: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "simetra-mailbox-"))
  file = join(dir, "mail.jsonl")
})

afterEach(() => rm(dir, { recursive: true, force: true }))

const line = (to: string, text: string) =>
  `${JSON.stringify({ to, subject: "Code", text, at: "2026-12-05T10:00:00.000Z" })}\n`

describe("createTestMailbox", () => {
  it("returns the last letter to the address, ignoring the case of the address", async () => {
    await writeFile(
      file,
      line("a@e2e.test", "first") +
        line("b@e2e.test", "other") +
        line("A@E2E.test", "second")
    )
    const mailbox = createTestMailbox({ file })
    expect(await mailbox.lastMailTo("a@E2E.TEST")).toEqual({
      to: "A@E2E.test",
      subject: "Code",
      text: "second",
      at: "2026-12-05T10:00:00.000Z",
    })
    expect(await mailbox.lastMailTo("c@e2e.test")).toBeUndefined()
  })

  it("an absent file is an empty mailbox", async () => {
    expect(
      await createTestMailbox({ file }).lastMailTo("a@e2e.test")
    ).toBeUndefined()
  })

  it("clear() empties the mailbox", async () => {
    await writeFile(file, line("a@e2e.test", "first"))
    const mailbox = createTestMailbox({ file })
    await mailbox.clear()
    expect(await readFile(file, "utf8")).toBe("")
    expect(await mailbox.lastMailTo("a@e2e.test")).toBeUndefined()
  })
})
