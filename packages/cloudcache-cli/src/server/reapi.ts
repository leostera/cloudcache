// Minimal protobuf decoding of the Remote Execution API messages Bazel stores in an HTTP cache
// (build/bazel/remote/execution/v2/remote_execution.proto). Only the fields that reference CAS
// blobs are read; everything else is skipped by wire type.

/** Thrown when a body is not a decodable `ActionResult` or `Tree`. */
export class ProtoDecodeError extends Error {
  override readonly name = "ProtoDecodeError";
}

/** A CAS blob reference: lowercase SHA-256 hex and size. */
export type Digest = Readonly<{ hash: string; sizeBytes: number }>;

const SHA256_HEX = /^[0-9a-f]{64}$/;

const WIRE_VARINT = 0;
const WIRE_I64 = 1;
const WIRE_LEN = 2;
const WIRE_I32 = 5;

type Field = { number: number; wire: number; varint: bigint; bytes: Uint8Array };

function* fields(buf: Uint8Array): Generator<Field> {
  let at = 0;
  const varint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (at >= buf.length) throw new ProtoDecodeError("truncated varint");
      const b = buf[at++] ?? 0;
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 63n) throw new ProtoDecodeError("varint too long");
    }
  };
  const empty = new Uint8Array(0);
  while (at < buf.length) {
    const key = varint();
    const number = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (number === 0) throw new ProtoDecodeError("field number 0");
    switch (wire) {
      case WIRE_VARINT:
        yield { number, wire, varint: varint(), bytes: empty };
        break;
      case WIRE_I64:
        if (at + 8 > buf.length) throw new ProtoDecodeError("truncated fixed64");
        at += 8;
        yield { number, wire, varint: 0n, bytes: empty };
        break;
      case WIRE_LEN: {
        const len = Number(varint());
        if (at + len > buf.length) throw new ProtoDecodeError("truncated length-delimited field");
        const bytes = buf.subarray(at, at + len);
        at += len;
        yield { number, wire, varint: 0n, bytes };
        break;
      }
      case WIRE_I32:
        if (at + 4 > buf.length) throw new ProtoDecodeError("truncated fixed32");
        at += 4;
        yield { number, wire, varint: 0n, bytes: empty };
        break;
      default:
        throw new ProtoDecodeError(`unsupported wire type ${wire}`);
    }
  }
}

function lenFields(buf: Uint8Array, number: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const f of fields(buf)) {
    if (f.number === number && f.wire === WIRE_LEN) out.push(f.bytes);
  }
  return out;
}

/** Decodes `Digest { string hash = 1; int64 size_bytes = 2; }`. */
function digest(buf: Uint8Array): Digest {
  let hash = "";
  let sizeBytes = 0;
  for (const f of fields(buf)) {
    if (f.number === 1 && f.wire === WIRE_LEN) hash = new TextDecoder().decode(f.bytes);
    if (f.number === 2 && f.wire === WIRE_VARINT) sizeBytes = Number(f.varint);
  }
  if (!SHA256_HEX.test(hash)) throw new ProtoDecodeError(`digest hash ${JSON.stringify(hash)} is not SHA-256 hex`);
  return { hash, sizeBytes };
}

/** Field `number` of `buf` decoded as a `Digest`, if present. */
function digestField(buf: Uint8Array, number: number): Digest | undefined {
  const [first] = lenFields(buf, number);
  return first === undefined ? undefined : digest(first);
}

/**
 * The CAS references of an `ActionResult`:
 * - `output_files[].digest` (2 → 2), `stdout_digest` (6), `stderr_digest` (8): blobs.
 * - `output_directories[].tree_digest` (3 → 3): a `Tree` blob whose files are listed separately
 *   by `treeFileRefs`.
 */
export function actionResultRefs(body: Uint8Array): { blobs: Digest[]; trees: Digest[] } {
  const blobs: Digest[] = [];
  const trees: Digest[] = [];
  for (const f of fields(body)) {
    if (f.wire !== WIRE_LEN) continue;
    if (f.number === 2) {
      const d = digestField(f.bytes, 2);
      if (d) blobs.push(d);
    } else if (f.number === 3) {
      const d = digestField(f.bytes, 3);
      if (d) trees.push(d);
    } else if (f.number === 6 || f.number === 8) {
      blobs.push(digest(f.bytes));
    }
  }
  return { blobs, trees };
}

/** File digests in a `Tree { Directory root = 1; repeated Directory children = 2; }`. */
export function treeFileRefs(body: Uint8Array): Digest[] {
  const out: Digest[] = [];
  for (const f of fields(body)) {
    if (f.wire !== WIRE_LEN || (f.number !== 1 && f.number !== 2)) continue;
    // Directory { repeated FileNode files = 1; ... }, FileNode { Digest digest = 2; ... }
    for (const fileNode of lenFields(f.bytes, 1)) {
      const d = digestField(fileNode, 2);
      if (d) out.push(d);
    }
  }
  return out;
}
