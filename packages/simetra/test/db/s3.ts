// S3-клієнт тестів: Garage стека, з фіксованим dev-ключем.
import { S3 } from "@aws-sdk/client-s3"
import {
  devSecret,
  profileStack,
  type TestProvider,
  type TestStack,
} from "./profile"

/**
 * The slice of the aggregate `S3` client that tests and the run-bucket
 * cleaner use; the production `fromS3Client` takes a subset of it.
 */
export type S3ClientLike = Pick<
  S3,
  | "putObject"
  | "getObject"
  | "deleteObject"
  | "listObjectsV2"
  | "deleteObjects"
  | "createBucket"
  | "deleteBucket"
>

export interface S3Config {
  endpoint: string
  region: string
  accessKeyId: string
  secretAccessKey: string
}

/** Access key id of the Garage dev key (the bucket gets it via `AllowBucketKey`). */
export function garageDevKeyId(): string {
  return devSecret("GARAGE_DEV_KEY_ID")
}

/**
 * The S3 config of a stack (or of the stack of profile `p`, computed now).
 * The Garage address comes from the stack, never from a constant.
 */
export function s3ConfigOf(target: TestStack | TestProvider): S3Config {
  const stack = typeof target === "string" ? profileStack(target) : target
  return {
    endpoint: stack.garageS3Url,
    region: "garage",
    accessKeyId: garageDevKeyId(),
    secretAccessKey: devSecret("GARAGE_DEV_KEY_SECRET"),
  }
}

/**
 * S3 client of a test stack: Garage (the S3 port of the stack index, region
 * `garage`, the dev key). Path-style: the stack resolves no bucket
 * subdomains.
 */
export function s3Of(stack: TestStack | TestProvider): S3ClientLike {
  const c = s3ConfigOf(stack)
  return new S3({
    endpoint: c.endpoint,
    region: c.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: c.accessKeyId,
      secretAccessKey: c.secretAccessKey,
    },
  })
}
