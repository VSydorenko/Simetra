// Файловий транспорт пошти e2e (спека тестового входу §2): кожен лист — рядок
// JSON `{ to, subject, text, at }` у файлі зі змінної `SIMETRA_TEST_MAIL_FILE`.
// Його обирає лише умова `simetra-e2e` підшляху `#mail` (збірка `build:e2e`),
// тож у production-збірці цього модуля немає; гілки за `NODE_ENV` тут нема.
import { appendFile } from "node:fs/promises"
import type { MailMessage, MailTransport } from "./mail"

export type { MailMessage, MailTransport } from "./mail"

const MAIL_FILE_VARIABLE = "SIMETRA_TEST_MAIL_FILE"

const fileTransport: MailTransport = {
  async send(message: MailMessage): Promise<void> {
    // Шлях читається під час надсилання: сервер e2e без пошти стартує й без нього
    const file = process.env[MAIL_FILE_VARIABLE]
    if (file === undefined || file === "") {
      throw new Error(`${MAIL_FILE_VARIABLE} is not set`)
    }
    const line = {
      to: message.to,
      subject: message.subject,
      text: message.text,
      at: new Date().toISOString(),
    }
    await appendFile(file, `${JSON.stringify(line)}\n`)
  },
}

export function appMailTransport(): MailTransport | undefined {
  return fileTransport
}
