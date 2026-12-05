// Шов пошти застосунку (Р-D5-5). Шаблон не має транспорту: застосунок повертає
// свій. Код шаблону бере цей модуль через `#mail`: збірка e2e (`build:e2e`)
// підставляє замість нього файловий транспорт `mail-file.ts`, а не гілка в коді.

export interface MailMessage {
  to: string
  subject: string
  text: string
}

export interface MailTransport {
  send(message: MailMessage): Promise<void>
}

export function appMailTransport(): MailTransport | undefined {
  return undefined
}
