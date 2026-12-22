// Garage стека розробки (`docker/compose.yaml`, профіль `files`): змінні S3 для
// `.env.dev` і початкове налаштування вузла — layout, ключ, бакет. Кожен крок
// спершу дивиться на стан, тож повторний `pnpm db:dev up --files` нічого не
// змінює. Скрипт у чистому Node і нічого не імпортує з монорепо.
import { randomBytes } from "node:crypto"

/** Бакет розробки; ключ має на нього читання, запис і власника. */
export const FILES_BUCKET = "app-files"
const S3_REGION = "garage"

const hex = (bytes) => randomBytes(bytes).toString("hex")

/**
 * Змінні `.env.dev` для файлів: порт S3, секрети вузла Garage (їх читає
 * compose) і п'ять `SIMETRA_S3_*` застосунку. Ідентифікатор ключа Garage —
 * `GK` і 24 hex-символи, секрет — 64 hex.
 */
export function filesEnvironment({ s3Port = 3900 } = {}) {
  return {
    SIMETRA_GARAGE_S3_PORT: String(s3Port),
    GARAGE_RPC_SECRET: hex(32),
    GARAGE_ADMIN_TOKEN: hex(32),
    SIMETRA_S3_ENDPOINT: `http://127.0.0.1:${s3Port}`,
    SIMETRA_S3_BUCKET: FILES_BUCKET,
    SIMETRA_S3_ACCESS_KEY_ID: `GK${hex(12)}`,
    SIMETRA_S3_SECRET_ACCESS_KEY: hex(32),
    SIMETRA_S3_REGION: S3_REGION,
  }
}

/**
 * Налаштовує вузол Garage через CLI контейнера. `exec` виконує
 * `docker compose exec -T garage /garage …` і віддає stdout промісом; адмінські виклики
 * йдуть через `json-api`, бо таблиці `garage status` не є контрактом.
 */
export async function initGarage(exec, env) {
  const garage = (args) =>
    exec([
      "exec",
      "-T",
      "-e",
      "RUST_LOG=garage=warn",
      "garage",
      "/garage",
      ...args,
    ])
  const api = async (endpoint, payload) =>
    JSON.parse(
      await garage(
        payload === undefined
          ? ["json-api", endpoint]
          : ["json-api", endpoint, JSON.stringify(payload)]
      )
    )
  const keyId = env.SIMETRA_S3_ACCESS_KEY_ID
  const bucket = env.SIMETRA_S3_BUCKET
  const node = (await api("GetClusterStatus")).nodes[0]
  if (node === undefined) throw new Error("Garage reports no nodes")
  if (node.role === null || node.role === undefined) {
    await garage(["layout", "assign", "-z", "dc1", "-c", "1G", node.id])
    const layout = await api("GetClusterLayout")
    await garage(["layout", "apply", "--version", String(layout.version + 1)])
  }
  if (!(await api("ListKeys")).some((k) => k.id === keyId))
    await garage([
      "key",
      "import",
      "--yes",
      "-n",
      bucket,
      keyId,
      env.SIMETRA_S3_SECRET_ACCESS_KEY,
    ])
  if (!(await api("ListBuckets")).some((b) => b.globalAliases.includes(bucket)))
    await garage(["bucket", "create", bucket])
  const granted = (
    await api("GetBucketInfo", { globalAlias: bucket })
  ).keys.find((k) => k.accessKeyId === keyId)?.permissions
  if (
    granted?.read !== true ||
    granted?.write !== true ||
    granted?.owner !== true
  )
    await garage([
      "bucket",
      "allow",
      "--read",
      "--write",
      "--owner",
      bucket,
      "--key",
      keyId,
    ])
}
