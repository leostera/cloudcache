// What the tests read from the Worker's API and the CLI's JSON output, parsed rather than cast: a
// response of the wrong shape fails where it is read, with the field that is wrong.

import { z } from "zod";

export const StatsSchema = z.object({
  complete: z.boolean(),
  trees: z.array(
    z.object({ name: z.string(), tool: z.string(), blobs: z.number(), hits: z.number(), exclusiveBytes: z.number() }),
  ),
  tools: z.array(z.object({ tool: z.string(), roots: z.number(), hits7d: z.number(), misses7d: z.number() })),
  unreferenced: z.object({ count: z.number() }),
});
export type Stats = z.infer<typeof StatsSchema>;

export const CollectionRunSchema = z.object({ rootsExpired: z.number(), blobsDeleted: z.number(), bytesFreed: z.number() });

/** `/has` answers, and a rejected publish's body. */
export const MissingSchema = z.object({ missing: z.array(z.string()) });

export const MultipartStartSchema = z.object({ uploadId: z.string() });

export const DaemonStatusSchema = z.object({
  mounts: z.array(z.object({ mountpoint: z.string(), unique_files_read: z.number() })),
  stats: z.object({ remote_fetches: z.number() }),
});

/** Parses a response body as JSON of the given shape. */
export async function readJson<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(await response.json());
}

/** The first of some values, which the test needs to exist. */
export function first<T>(values: Iterable<T>, what = "a value"): T {
  for (const value of values) return value;
  throw new Error(`expected ${what}, found none`);
}

/** A map's value for a key the test needs it to have. */
export function lookup<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const value = map.get(key);
  if (value === undefined) throw new Error(`expected an entry for ${String(key)}`);
  return value;
}
