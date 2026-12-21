// Розбір змінних S3 — один на сервер шаблону й команди CLI `simetra
// files-bind` / `files-reconcile`: однакова відмова з тим самим кодом, без
// копії в кожному споживачі. T3 не читає `process.env` сам — оточення передає
// виклик.

/** The configured file storage: S3-compatible address, bucket and access key. */
export interface FileStorageConfig {
  endpoint: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  region: string
}

const FILE_STORAGE_VARIABLES = [
  "SIMETRA_S3_ENDPOINT",
  "SIMETRA_S3_BUCKET",
  "SIMETRA_S3_ACCESS_KEY_ID",
  "SIMETRA_S3_SECRET_ACCESS_KEY",
  "SIMETRA_S3_REGION",
] as const

/** A refused file storage config; `code` repeats the code the message ends with. */
export class FileStorageConfigError extends Error {
  readonly code: "files-config-incomplete" | "files-config-invalid"

  constructor(code: FileStorageConfigError["code"], message: string) {
    super(message)
    this.name = "FileStorageConfigError"
    this.code = code
  }
}

/**
 * Parses the five `SIMETRA_S3_*` variables of `env`: all five or none.
 * `undefined` when none is set (an empty value counts as not set); a partial
 * set throws `files-config-incomplete`, an endpoint that is not an http(s)
 * URL throws `files-config-invalid`. Messages name the variables, never their
 * values: the access key is among them.
 */
export function fileStorageConfig(
  env: Readonly<Record<string, string | undefined>>
): FileStorageConfig | undefined {
  const values = FILE_STORAGE_VARIABLES.map((name) => env[name] ?? "")
  const present = values.filter((value) => value !== "").length
  if (present === 0) return undefined
  if (present !== values.length) {
    const missing = FILE_STORAGE_VARIABLES.filter(
      (_, index) => values[index] === ""
    )
    throw new FileStorageConfigError(
      "files-config-incomplete",
      `File storage is half-configured: ${missing.join(", ")} not set. The five SIMETRA_S3_* variables are set together or not at all. Set the missing variables, or unset all five to run without file storage. (files-config-incomplete)`
    )
  }
  const [endpoint, bucket, accessKeyId, secretAccessKey, region] = values as [
    string,
    string,
    string,
    string,
    string,
  ]
  let protocol: string
  try {
    protocol = new URL(endpoint).protocol
  } catch {
    protocol = ""
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new FileStorageConfigError(
      "files-config-invalid",
      "SIMETRA_S3_ENDPOINT is not an http: or https: URL: the S3 client needs an absolute address. Set it to the address of the S3-compatible service, for example http://127.0.0.1:3900. (files-config-invalid)"
    )
  }
  return { endpoint, bucket, accessKeyId, secretAccessKey, region }
}

/** Constructor options of the `S3` client of `@aws-sdk/client-s3`. */
export interface S3ClientOptions {
  endpoint: string
  region: string
  forcePathStyle: true
  credentials: { accessKeyId: string; secretAccessKey: string }
}

/**
 * Options for `new S3(...)` of `@aws-sdk/client-s3` over `config`, with
 * path-style addressing. Pass the client with `config.bucket` to
 * `fromS3Client`.
 */
export function s3ClientOptions(config: FileStorageConfig): S3ClientOptions {
  return {
    endpoint: config.endpoint,
    region: config.region,
    // Garage і MinIO не розв'язують піддомени бакета
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  }
}
