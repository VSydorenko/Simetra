// `pnpm accounts:import --file <accounts.jsonl>`: імпорт облікових записів з
// файлу JSON Lines (спека маршруту на postgres §5.3) — команда CLI `simetra
// accounts-import`. На відміну від `dev-user` вона не лише для розробки — нею
// переносять облікові записи у робочу базу, тож запобіжника «база розробника»
// немає: захист — закрита схема файлу, передперевірка «усе або нічого» й
// перевірка тригера провізії, а ціль команда друкує до запису. Пароль не
// пишеться; вхід імпортованого — кодом на пошту чи провайдером. Команда працює
// роллю `simetra_auth`, як сервер авторизації.
import { runSimetra } from "./run-process.mjs"

process.exitCode = await runSimetra(
  [
    "accounts-import",
    "--auth",
    "scripts/account-auth.mjs",
    ...process.argv.slice(2),
  ],
  process.env.SIMETRA_AUTH_DATABASE_URL ?? "",
  { output: "inherit" }
)
