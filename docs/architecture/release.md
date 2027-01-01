# Реліз: публікація пакетів на npmjs

Публікуються `simetra` і `@simetrajs/designer`; решта пакетів workspace —
`private`. Рішення й причини — [платформна спека](../superpowers/specs/2026-09-24-simetra-platform-design.md)
§11 «Доставка» і рішення Р1 (одна версія на всі пакети).

## Що в пакеті

Розробка йде на сирому TS: dev-`exports` і dev-`bin` ведуть у `src/` і
`bin/simetra.mjs`. Пакет збирається tsdown у `dist/`, і `pnpm pack` бере поля
`publishConfig`, тож споживач отримує лише зібране:

- `simetra` — входи `publishConfig.exports` у `packages/simetra/package.json`
  (ярус чи окремий вхід ярусу) з `.d.ts`, плюс `schemas/` для `$schema`
  файлів метаданих. Самопосилання `simetra/<ярус>` у `dist` лишаються
  зовнішніми: ярус існує в одному екземплярі. Бібліотеки входів T4–T6 (React,
  роутер, форма, віртуалізатор, `centrifuge`, MCP) — optional peers
  (`peerDependenciesMeta`): споживач ставить лише ті, що потрібні його
  входам. Код з DOM і JSX (`ui`, `shell`, `data/react`) перевіряє окремий
  `tsconfig.dom.json`; основний `tsconfig.json` його виключає.
- `@simetrajs/designer` — `dist/main.js` як бінарник `simetra` і скіли
  споживача `skills/`.

Склад і поведінку пакетів тримає гейт пакування:

```bash
pnpm build:packages && pnpm test:packaging
```

Він пакує tarball-и, ставить їх через `npm install` у тимчасовий проєкт
споживача і проганяє імпорт ярусів у чистому Node, `simetra --version`,
`compile`, `fix` (шлях `$schema` у `node_modules/simetra/schemas/`), MCP,
`simetra init` (лінки скілів, `init --check`, повторний запуск без змін,
вміст скіла крізь лінк після оновлення пакета, запуск MCP-сервера з
згенерованого конфігу, споживач на pnpm), publint і arethetypeswrong. Він же
тримає єдиність: кожен ярус у `dist` самодостатній (спільний чанк — лише
модулі навколо стану-одинака, який ділять два входи; перелік — `CHUNKS` тесту пакування), peer-и імпортуються голими
специфікаторами, а Vite-бандл споживача має рівно одну копію кожної бібліотеки
зі станом на рівні модуля (`SINGLE_COPY` у
`packages/designer/test/packaging/published-packages.pack.test.ts`). Гейт
копії шаблону (`packages/designer/test/packaging/template-copy.pack.test.ts`)
ставить копію `packages/create-simetra-app/template/` поза репо з тих самих
tarball-ів і проганяє її `typecheck`, `lint`, `test` і `test:db` без правок
(`test:db` — на стеку postgres під сторожем пулу). Той самий гейт іде job `packaging` у CI і в job `package` воркфлоу публікації.

## Як випустити версію

1. Підняти версію **в усіх** не-`private` маніфестах `packages/*` до одного
   числа (`X.Y.Z` або пререліз `X.Y.Z-rc.N`) і `PLATFORM_VERSION` у
   `packages/simetra/src/model/runtime/platform-version.ts` (рівність тримає тест),
   перегенерувати каталоги шаблону
   (`node packages/create-simetra-app/template/scripts/generate-catalogs.mjs`:
   каталог несе версію платформи, застарілий ловить тест свіжості шаблону) —
   усе окремим комітом `chore(release): vX.Y.Z`. Версія платформи входить у стан
   застосування й артефакт плану: `apply` відмовляє файлу плану, зробленому
   іншою версією, тож незастосовані плани після релізу будуються заново.
2. Перед комітом — гейти з `AGENTS.md` § "Commands and gates", `pnpm test:db:pg`
   і гейт пакування.
3. Merge у `main`. Воркфлоу `.github/workflows/publish-packages.yml` збирає
   пакети, проганяє гейт пакування, публікує версії, яких ще немає в реєстрі
   (`scripts/release/publish.mts`), і ставить тег `vX.Y.Z`.

Воркфлоу складається з двох job-ів, бо код залежностей, збірки й тестів не має
виконуватись у процесі, що може отримати OIDC-токен публікації. Job `package`
(без `id-token`) збирає, пакує tarball-и один раз (`publish.mts --pack`), ганяє
на них гейт пакування (`SIMETRA_PACKED_DIR`) і віддає артефакт та sha256 виходом
job-а. Job `publish` (з `id-token`) не ставить залежностей: завантажує
артефакт, звіряє набір файлів і хеші (`verify-packed.mts`) і публікує ті самі
байти (`publish.mts --from`, `npm publish --ignore-scripts`).

Воркфлоу публікує лише з `main`: ручний запуск з іншої гілки пропускає job,
бо trusted publisher прив'язаний до файлу воркфлоу, а не до гілки. Пререліз
іде під dist-tag `next`, решта — `latest`. Merge без підняття версії
нічого не публікує. Повторний запуск воркфлоу (`workflow_dispatch`) безпечний:
опубліковане пропускається, наявний тег лишається.

`node scripts/release/publish.mts --dry-run` показує, що поїде, без публікації.

## Пререліз з `main` під `next`

Споживач, якому потрібна зміна до релізу, ставить `simetra@next` і
`@simetrajs/designer@next`: обидва пакети однієї версії `<база>-next.<N>`,
а `@simetrajs/designer` залежить від `simetra` рівно цієї версії.

Пререліз іде сам: після успішного CI на push у `main` воркфлоу
`publish-packages.yml` запускається тригером `workflow_run` і публікує
`<база>-next.<N>`, коли від коміту останнього пререлізу змінились файли пакетів
`simetra` чи `@simetrajs/designer`, що йдуть у tarball (без тестів і документів;
правило — `changesPackage` у `scripts/release/prerelease.mts`). Зміна лише
документації чи інших пакетів нової версії не дає: у журналі запуску рядок
`prerelease: skip — …`. Коміт останнього пререлізу воркфлоу бере з поля
`gitHead` версії під `next`; якщо поля немає чи коміту нема в історії,
публікує. Якщо `main` пішов далі, поки йшов CI (його коміт уже не HEAD), прогін
пропускається: job `gate` порівнює перевірений коміт із HEAD `main` до будь-якого
checkout і пише `prerelease: skip — main moved`; пререліз опублікує прогін, який
запустить CI новішого коміту. Інакше визначення воркфлоу з HEAD `main` йшло б над
деревом старого коміту без своїх скриптів. Коли в `main` стабільна версія, якої ще немає в реєстрі, пререліз
пропускається: її публікує стабільний шлях.

Ручний запуск того самого воркфлоу (Actions → «Publish packages» → Run
workflow на `main`, `prerelease` увімкнено) лишається для повтору після
падіння; його не стримує перевірка змін. Власник вручну публікує лише
стабільні версії. Поле `base` (`X.Y.Z`) за замовчуванням — наступна мінорна
після версії маніфестів. Воркфлоу:

1. `scripts/release/prepare-prerelease.mts` бере найбільший `<база>-next.<N>`
   серед опублікованих версій обох пакетів, ставить `N+1` у маніфести,
   `PLATFORM_VERSION` і `gitHead` (коміт збірки) та перегенеровує каталоги
   шаблону — лише в робочому дереві раннера (коміту немає);
2. збирає пакети, проганяє гейт пакування, публікує з dist-tag `next`;
3. тег `vX.Y.Z` не ставить: тег означає стабільний реліз.

Публікація йде тим самим файлом воркфлоу, бо trusted publisher прив'язаний до
нього. Повтор після падіння бере новий номер `N`, бо рахує його заново над
реєстром; наполовину опублікований номер лишається в реєстрі сиротою, а
обидва пакети нового запуску мають одну версію.

Перевірка: `npm view simetra dist-tags` показує `next`; у чистому проєкті
`npm i simetra@next @simetrajs/designer@next` ставить пару однієї версії без
`overrides`.

## Образ Postgres профілю `postgres`

Simetra публікує стадію `profile` з `docker/postgres/Dockerfile` як
`ghcr.io/vsydorenko/simetra-postgres` (`linux/amd64`, `linux/arm64`) з тегами
`<pg>-<n>` і `<pg>`; стадія `stack` (pgTAP для стеку монорепо) не публікується.
Тег — рядок `LABEL org.opencontainers.image.version=<pg>-<n>` стадії `profile`.

- Запуск — вручну з `main`: `gh workflow run postgres-image.yml --ref main`
  (`.github/workflows/postgres-image.yml`; злиття PR нічого не публікує).
- `<pg>-<n>` не перезаписується вручну: новий вміст стадії `profile` → новий
  `n` у рядку тегу, потім запуск воркфлоу.
- Той самий образ підіймає репетиція: його тег і дайджест — стала
  `COPY_SERVER_IMAGE` у `packages/designer/src/copy/image.ts`. Новий `<pg>-<n>`
  іде двома PR, бо дайджест з'являється лише з публікацією:
  1. мітка в Dockerfile і тег у сталій; дайджест лишається старим, і репетиція
     ще бере старий образ — docker дивиться на дайджест, а не на тег;
  2. одразу після публікації — новий дайджест індексу з
     `docker buildx imagetools inspect ghcr.io/vsydorenko/simetra-postgres:<pg>-<n>`.

  Тест звіряє лише тег із міткою: забутий другий крок він не покаже.
- Після першої публікації пакет у GHCR треба зробити public.

## Авторизація: Trusted Publishing

CI публікує без токена: npm CLI (≥ 11.5.1) обмінює OIDC-токен GitHub Actions
на право публікації й додає provenance. Trusted publisher налаштовується на
npmjs для кожного пакета окремо, і лише для пакета, який уже є в реєстрі.

Provenance звіряє `repository.url` маніфесту з репо воркфлоу: поле має вести
рівно на репо, з якого йде публікація. Перенос репо — це правка
`repository.url` в обох маніфестах і trusted publisher обох пакетів.

## Перша публікація нового пакета

Робить власник, бо до першої версії trusted publisher налаштувати неможливо:

1. `npm login` (з 2FA), `npm whoami`; акаунт — член організації `simetrajs` з
   правом публікації.
2. На релізному коміті: `pnpm install --frozen-lockfile && pnpm build:packages
&& pnpm test:packaging && node scripts/release/publish.mts`. Гейт пакування
   потребує запущеного стека postgres (`pnpm db:pg:start`). npm просить
   2FA для кожного пакета; опубліковане раніше пропускається.
3. npmjs.com → пакет → Settings → Trusted Publisher → GitHub Actions:
   власник і репо з `repository.url`, workflow `publish-packages.yml`,
   environment порожнє. Там само Publishing access → «Require two-factor
   authentication and disallow tokens».
4. Merge у `main`: воркфлоу бачить версію опублікованою, нічого не публікує й
   ставить тег. Наступні версії публікує CI.

Новий публічний пакет додається в `PUBLISH_ORDER` скрипту публікації (залежність
раніше за залежного) — скрипт падає на публічному пакеті поза списком.

## Типові проблеми

| Симптом                                       | Причина                                                                                    | Що робити                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `404 Not Found - PUT` під час публікації в CI | trusted publisher для пакета не налаштовано або налаштовано на інший репо чи файл воркфлоу | перевірити налаштування пакета на npmjs; новий пакет — перша публікація вручну |
| `401` / `ENEEDAUTH`                           | немає `registry-url` у `actions/setup-node` — `.npmrc` не створився                        | повернути `registry-url`                                                       |
| крок «Check npm version» червоний             | npm, що йде з Node з `.node-version`, старіший за 11.5.1                                   | підняти Node або поставити новіший npm у воркфлоу                              |
| `402 Payment Required`                        | scoped-пакет без `publishConfig.access: "public"`                                          | додати поле                                                                    |
| provenance відхилено                          | `repository.url` не збігається з репо воркфлоу                                             | виправити `repository.url`                                                     |
| `versions differ` зі скрипта                  | версії маніфестів розійшлися (Р1)                                                          | підняти всі до одного числа                                                    |
