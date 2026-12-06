// Structural types for the Workers bindings CloudCache uses, so the server builds without the full
// Workers type definitions.

export interface R2UploadedPartLike {
  partNumber: number;
  etag: string;
}

export interface R2MultipartUploadLike {
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob,
  ): Promise<R2UploadedPartLike>;
  complete(uploadedParts: R2UploadedPartLike[]): Promise<R2ObjectLike>;
}

export interface R2ObjectLike {
  readonly key?: string;
  readonly size: number;
  readonly uploaded?: Date;
  readonly etag?: string;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  readonly body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2ListedObjectLike {
  readonly key: string;
  readonly size: number;
  readonly uploaded: Date;
}

export interface R2ListResultLike {
  readonly objects: R2ListedObjectLike[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

export type R2PutValue = ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob | null;

export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(key: string, value: R2PutValue, options?: { sha256?: string }): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<R2ListResultLike>;
  createMultipartUpload(key: string): Promise<R2MultipartUploadLike>;
  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUploadLike;
}

export interface DurableObjectStubLike<T> {
  get(id: unknown): T;
  idFromName(name: string): unknown;
}
