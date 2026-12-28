// Склад збірки (спека П4-D §8.3): production-збірка шаблону не несе ні
// секретів у клієнтських асетах, ні шляху dev-користувача, ні тестових входів.
// Кожна перевірка має негативний контроль — збірку з навмисним витоком: гейт,
// який нічого не знаходить, нічого й не довів би.
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises"
import { afterAll, describe, expect, it } from "vitest"
import {
  copyTemplate,
  findNeedles,
  removeCopies,
  viteBuild,
} from "./template-copy"

afterAll(removeCopies)

const tag = randomBytes(6).toString("hex")
/** Значення змінних збірки: сентинели, які не мають потрапити в клієнтські асети. */
const SENTINELS = {
  SIMETRA_RUNTIME_DATABASE_URL: `postgresql://sentinel-runtime-${tag}:pw@sentinel.test/db`,
  SIMETRA_AUTH_DATABASE_URL: `postgresql://sentinel-auth-${tag}:pw@sentinel.test/db`,
  BETTER_AUTH_SECRET: `sentinel-secret-${tag}`,
  // Ключі сервера авторизації агентів: збірка їх не читає, тож у клієнтські
  // асети вони потрапити не можуть, окрім як літералом. Значення без лапок:
  // контроль-витік вставляє їх через JSON.stringify
  SIMETRA_AGENT_OAUTH_COOKIE_KEYS: `sentinel-agent-cookie-keys-${tag}`,
  SIMETRA_AGENT_OAUTH_SIGNING_KEY: `sentinel-agent-signing-key-${tag}`,
}

/**
 * Ім'я змінної файлового транспорту пошти e2e (`src/server/mail-file.ts`,
 * спека тестового входу §2, «Скринька пошти»): літерал переживає мініфікацію, тож за ним видно, що транспорт
 * потрапив у збірку. Літерал, а не імпорт зі шаблону: мутація імені не має
 * зробити перевірку сліпою.
 */
const MAIL_FILE_VARIABLE = "SIMETRA_TEST_MAIL_FILE"

/** Маркери, яких у production-збірці бути не може. */
const MARKERS = [
  // рядкова стала `dev-user.mjs`: за нею видно, що скрипт потрапив у збірку
  "simetra-dev-user-script",
  "simetra/server/testing",
  "simetra/data/testing",
  "countingTransport",
  "__oracle",
  MAIL_FILE_VARIABLE,
]

/**
 * Серверний код, якого в клієнтських асетах бути не може (клієнтський граф
 * імпортує `data-transport.ts`, тож серверні імпорти можуть протекти разом із ним). Маркери — рядки, що переживають мініфікацію:
 * назва змінної пулу, текст помилки драйвера `pg`, назва секрету Better Auth,
 * назва внутрішнього заголовка `requestId` (є лише в серверному entry й
 * `request-context.ts`) і два рядки коду журналу: змінна рівня (живе лише в
 * `journal.ts`) та назва події помилки маршруту (лише в `route-error.ts`).
 * Останній — код відмови з модуля об'єкта (`stock-shortage.ts`).
 */
const SERVER_MARKERS = [
  "SIMETRA_RUNTIME_DATABASE_URL",
  "x-simetra-request-id",
  "Connection terminated unexpectedly",
  "BETTER_AUTH_SECRET",
  "SIMETRA_JOURNAL_LEVEL",
  "host.route-error",
  "stock-shortage",
]

/**
 * Рядки модуля `centrifuge`, що переживають мініфікацію (літерали SDK). Сервер
 * сигналів не збирає (І8 D5): модуль живе лише в клієнтському графі.
 */
const CENTRIFUGE_MARKERS = [
  "centrifuge.debug",
  "__centrifuge_debug:connect_frame_sent",
]

async function leaks(dir: string) {
  return {
    publicSentinels: await findNeedles(
      join(dir, ".output/public"),
      Object.values(SENTINELS)
    ),
    markers: await findNeedles(join(dir, ".output"), MARKERS),
    centrifugeInServer: await findNeedles(
      join(dir, ".output/server"),
      CENTRIFUGE_MARKERS
    ),
    serverInClient: await findNeedles(
      join(dir, ".output/public"),
      SERVER_MARKERS
    ),
  }
}

describe("production build content", () => {
  it("has no sentinel in the client assets and no marker anywhere", async () => {
    const dir = await copyTemplate("clean")
    // Змінна пошти в оточенні збірки: умова `#mail` за змінною, а не за
    // режимом Vite, протягла б файловий транспорт і сюди
    await viteBuild(dir, {
      ...SENTINELS,
      [MAIL_FILE_VARIABLE]: join(dir, "mail.jsonl"),
    })
    expect(await leaks(dir)).toEqual({
      publicSentinels: {},
      markers: {},
      centrifugeInServer: {},
      serverInClient: {},
    })
    // Код форми накладної — власний файл браузера, який вантажать за потребою:
    // генерований `#metadata/…` розв'язано, а `serverInClient` вище судить і його
    const assets = await readdir(join(dir, ".output/public/assets"))
    expect(
      assets.filter((name) => /^GoodsIssue\.form-.+\.js$/.test(name))
    ).toHaveLength(1)
    // Кожен серверний маркер справді є в серверному бандлі: інакше «відсутній
    // у клієнтському» нічого б не довело (маркер, якого немає ніде, не бачить витоку)
    const server = await findNeedles(
      join(dir, ".output/server"),
      SERVER_MARKERS
    )
    expect([...new Set(Object.values(server).flat())].sort()).toEqual(
      [...SERVER_MARKERS].sort()
    )
    // Позитивний контроль маркера: у клієнтських асетах `centrifuge` є, тож
    // порожній серверний результат означає відсутність модуля, а не сліпий маркер
    const client = await findNeedles(
      join(dir, ".output/public"),
      CENTRIFUGE_MARKERS
    )
    expect([...new Set(Object.values(client).flat())].sort()).toEqual(
      [...CENTRIFUGE_MARKERS].sort()
    )
  })

  it("the centrifuge check finds the module in the server output (negative control)", async () => {
    const dir = await copyTemplate("centrifuge-in-server")
    // Серверний модуль, що тягне `centrifuge`, у вході сервера
    await writeFile(
      join(dir, "src/server/leak-centrifuge.ts"),
      `import { Centrifuge } from "centrifuge"
console.log(typeof Centrifuge)
`
    )
    await appendFile(
      join(dir, "src/server.ts"),
      `import "./server/leak-centrifuge"\n`
    )
    await viteBuild(dir, SENTINELS)
    const found = await leaks(dir)
    expect(
      [...new Set(Object.values(found.centrifugeInServer).flat())].sort()
    ).toEqual([...CENTRIFUGE_MARKERS].sort())
  })

  it("the server-in-client check finds a server import in the client graph (negative control)", async () => {
    const dir = await copyTemplate("server-in-client")
    // Захист імпорту Start спинив би збірку на генерованій мапі модулів
    // раніше, ніж маркери потрапили б у клієнтські асети
    const config = join(dir, "vite.config.ts")
    const text = await readFile(config, "utf8")
    expect(text).toContain("importProtection: {")
    await writeFile(
      config,
      text.replace("importProtection: {", "importProtection: { enabled: false,")
    )
    // Клієнтський маршрут тягне серверний модуль із пулом і каталогом рантайму,
    // заголовок `requestId` і назву події журналу. Вираз вживає самі сталі, а не
    // `createServerOnlyFn`: компілятор Start вирізає тіло такої обгортки, і
    // маркер зник би сам, а не через гейт
    await mkdir(join(dir, "src/routes"), { recursive: true })
    await writeFile(
      join(dir, "src/routes/server-leak.tsx"),
      `import { createFileRoute } from "@tanstack/react-router"
import { getDataHandler, serverHash } from "../server/runtime"
import { verifySession } from "../server/auth"
import { REQUEST_ID_HEADER } from "../server/request-context"
import { ROUTE_ERROR_EVENT } from "../server/route-error"
export const Route = createFileRoute("/server-leak")({
  component: () => <p>{serverHash}{typeof verifySession}{typeof getDataHandler}{REQUEST_ID_HEADER}{ROUTE_ERROR_EVENT}</p>,
})
`
    )
    await viteBuild(dir, SENTINELS)
    const found = await leaks(dir)
    // Кожен маркер, а не будь-який: пропущений маркер означав би сліпу перевірку
    expect(
      [...new Set(Object.values(found.serverInClient).flat())].sort()
    ).toEqual([...SERVER_MARKERS].sort())
  })

  // Код форми лежить поруч із модулем того самого об'єкта, і взяти звідти
  // функцію — природна помилка: правила сервера пішли б у кожен браузер
  const MODULE = "metadata/documents/GoodsIssue/GoodsIssue.module.ts"
  const ROUTE = `import { createFileRoute } from "@tanstack/react-router"
export const Route = createFileRoute("/modules-leak")({
  component: () => <p>{typeof leaked}</p>,
})
`
  it.concurrent.each([
    [
      "the generated map in a route",
      "src/routes/modules-leak.tsx",
      `import { objectModules as leaked } from "../../generated/object-modules.server"\n${ROUTE}`,
      "generated/object-modules.server",
    ],
    [
      "a module in a route",
      "src/routes/modules-leak.tsx",
      `import leaked from "#${MODULE}"\n${ROUTE}`,
      MODULE,
    ],
    [
      "a module in form code",
      "metadata/documents/GoodsIssue/GoodsIssue.form.ts",
      `import leaked from "./GoodsIssue.module.ts"\nconsole.log(leaked)\n`,
      "GoodsIssue.module",
    ],
    [
      "the generated map in form code",
      "metadata/documents/GoodsIssue/GoodsIssue.form.ts",
      `import { objectModules as leaked } from "../../../generated/object-modules.server"\nconsole.log(leaked)\n`,
      "generated/object-modules.server",
    ],
  ])("refuses %s", async (label, file, code, named) => {
    const dir = await copyTemplate(label.replaceAll(" ", "-"))
    await appendFile(join(dir, file), code)
    const failure = await viteBuild(dir, SENTINELS).then(
      () => "the build passed",
      (error: unknown) => String(error)
    )
    expect(failure).toContain("Import denied in client environment")
    expect(failure).toContain(named)
  })

  it("the check finds a leak (negative control)", async () => {
    const dir = await copyTemplate("leak")
    // Секрети літералом у клієнтському маршруті...
    await mkdir(join(dir, "src/routes"), { recursive: true })
    await writeFile(
      join(dir, "src/routes/leak.tsx"),
      `import { createFileRoute } from "@tanstack/react-router"
export const Route = createFileRoute("/leak")({
  component: () => <p>{${JSON.stringify(Object.values(SENTINELS).join(" "))}}</p>,
})
`
    )
    // ...і скрипт dev-користувача, імпортований з `src/`
    await writeFile(
      join(dir, "src/server/leak-dev-user.ts"),
      `import { DEV_USER_MARKER } from "../../scripts/dev-user.mjs"
console.log(DEV_USER_MARKER)
`
    )
    await appendFile(
      join(dir, "src/server.ts"),
      `import "./server/leak-dev-user"\n`
    )
    await viteBuild(dir, SENTINELS)
    const found = await leaks(dir)
    const publicHits = Object.values(found.publicSentinels).flat()
    for (const sentinel of Object.values(SENTINELS))
      expect(publicHits).toContain(sentinel)
    expect(Object.values(found.markers).flat()).toContain(
      "simetra-dev-user-script"
    )
  })

  it("the e2e build carries the mail file transport (positive control)", async () => {
    // Режим `e2e` без змінної пошти в оточенні: умову вмикає саме режим
    const dir = await copyTemplate("e2e-mail")
    await viteBuild(dir, SENTINELS, "e2e")
    const found = await leaks(dir)
    expect(Object.values(found.markers).flat()).toContain(MAIL_FILE_VARIABLE)
  })
})
