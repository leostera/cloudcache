// What the ledger reports and the dashboard shows (RFD0003). Shared by the server and the UI, so
// neither depends on the other's code.

/** Blob namespaces: BLAKE3 packs (`b/`) and Bazel's SHA-256 CAS (`bazel/cas/`). */
export type BlobNamespace = "b" | "cas";
/** Root kinds: tree manifests (`m/`) and Bazel action results (`bazel/ac/`). */
export type RootKind = "tree" | "action";

/** Collection policy, parsed once from the Worker's text bindings. */
export type Policy = Readonly<{
  retentionMs: number;
  maxStorageBytes: number | null;
  graceMs: number;
}>;

export type CollectionRun = {
  startedAt: number;
  finishedAt: number;
  rootsExpired: number;
  blobsDeleted: number;
  bytesFreed: number;
};

export type LedgerStats = {
  now: number;
  complete: boolean;
  policy: Policy;
  nextCollectionAt: number | null;
  blobs: { ns: BlobNamespace; count: number; bytes: number }[];
  unreferenced: { count: number; bytes: number };
  roots: { kind: RootKind; count: number; bytes: number; hits: number }[];
  tools: { tool: string; roots: number; bytes: number; hits7d: number; misses7d: number; lastUsedAt: number | null }[];
  trees: {
    name: string;
    tool: string;
    manifestBytes: number;
    bytes: number;
    exclusiveBytes: number;
    blobs: number;
    hits: number;
    createdAt: number;
    lastUsedAt: number;
    expiresAt: number;
  }[];
  runs: CollectionRun[];
};
