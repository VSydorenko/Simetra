import { describe, expect, it } from "vitest"
import {
  fileStorageConfig,
  FileStorageConfigError,
  s3ClientOptions,
} from "../index"

const S3 = {
  SIMETRA_S3_ENDPOINT: "http://127.0.0.1:3900",
  SIMETRA_S3_BUCKET: "files",
  SIMETRA_S3_ACCESS_KEY_ID: "key-id",
  SIMETRA_S3_SECRET_ACCESS_KEY: "secret-key-value",
  SIMETRA_S3_REGION: "garage",
}

const without = (name: string) => ({ ...S3, [name]: undefined })

describe("fileStorageConfig", () => {
  it("is undefined when none of the variables is set", () => {
    expect(fileStorageConfig({})).toBeUndefined()
  })

  it("reads the five variables", () => {
    expect(fileStorageConfig(S3)).toEqual({
      endpoint: S3.SIMETRA_S3_ENDPOINT,
      bucket: "files",
      accessKeyId: "key-id",
      secretAccessKey: "secret-key-value",
      region: "garage",
    })
  })

  it.each(Object.keys(S3))(
    "refuses a set without %s with a stable code and no values",
    (missing) => {
      let caught: unknown
      try {
        fileStorageConfig(without(missing))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(FileStorageConfigError)
      const { code, message } = caught as FileStorageConfigError
      expect(code).toBe("files-config-incomplete")
      expect(message).toContain(missing)
      expect(message).toContain("(files-config-incomplete)")
      expect(message).not.toContain("secret-key-value")
    }
  )

  it("treats an empty variable as not set", () => {
    expect(() => fileStorageConfig({ ...S3, SIMETRA_S3_REGION: "" })).toThrow(
      /files-config-incomplete/
    )
  })

  it.each(["garage:3900", "x:1", "ftp://127.0.0.1:3900"])(
    "refuses the endpoint %s that is not an http(s) URL",
    (endpoint) => {
      let caught: unknown
      try {
        fileStorageConfig({ ...S3, SIMETRA_S3_ENDPOINT: endpoint })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(FileStorageConfigError)
      expect((caught as FileStorageConfigError).code).toBe(
        "files-config-invalid"
      )
      expect((caught as Error).message).toContain("(files-config-invalid)")
    }
  )
})

describe("s3ClientOptions", () => {
  it("builds path-style options with the access key of the config", () => {
    const config = fileStorageConfig(S3)!
    expect(s3ClientOptions(config)).toEqual({
      endpoint: "http://127.0.0.1:3900",
      region: "garage",
      forcePathStyle: true,
      credentials: {
        accessKeyId: "key-id",
        secretAccessKey: "secret-key-value",
      },
    })
  })
})
