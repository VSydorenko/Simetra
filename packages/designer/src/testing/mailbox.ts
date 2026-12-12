import { readFile, writeFile } from "node:fs/promises"

/** One letter in the test mailbox file: a JSON line the template mail transport writes. */
export interface TestMail {
  to: string
  subject: string
  text: string
  /** ISO time the transport wrote the letter. */
  at: string
}

/** Reader of the test mailbox file. */
export interface TestMailbox {
  /**
   * The last letter sent to `address` (compared case-insensitively), or
   * `undefined` when there is none yet.
   */
  lastMailTo(address: string): Promise<TestMail | undefined>
  /** Empties the mailbox file. */
  clear(): Promise<void>
}

// Файлу ще немає, доки транспорт не написав першого листа: це порожня
// скринька, а не помилка
async function readLines(file: string): Promise<string[]> {
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  return text.split("\n").filter((line) => line !== "")
}

/**
 * Reader of the mailbox file the template mail transport writes in the e2e
 * build (`SIMETRA_TEST_MAIL_FILE`): one JSON line `{ to, subject, text, at }`
 * per letter.
 */
export function createTestMailbox({ file }: { file: string }): TestMailbox {
  return {
    async lastMailTo(address) {
      const wanted = address.toLowerCase()
      const letters = (await readLines(file)).map(
        (line) => JSON.parse(line) as TestMail
      )
      // Останній лист — наймолодший рядок файлу: транспорт лише дописує
      return letters.reverse().find((mail) => mail.to.toLowerCase() === wanted)
    },
    async clear() {
      await writeFile(file, "")
    },
  }
}
