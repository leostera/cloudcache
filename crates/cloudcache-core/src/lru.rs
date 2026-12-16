use std::collections::{HashMap, HashSet, VecDeque};

use crate::BlobHash;

/// Whether a blob is already in R2, so evicting it locally loses nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Durability {
    InR2,
    LocalOnly,
}

/// Which blobs an eviction may remove.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvictionPolicy {
    /// Only blobs confirmed in R2: the cache has a remote to refetch them from.
    DurableOnly,
    /// Any unpinned blob: there is no remote, so the local cache is the only copy anyway.
    Any,
}

/// A blob an eviction removed, for the caller to delete from disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Evicted {
    pub hash: BlobHash,
    pub size: u64,
}

#[derive(Debug, Clone, Copy)]
struct Entry {
    size: u64,
    generation: u64,
}

/// A use of a blob, in order; stale once the blob is used again (its generation moves on).
#[derive(Debug, Clone, Copy)]
struct Use {
    hash: BlobHash,
    generation: u64,
}

#[derive(Debug)]
pub struct LruState {
    entries: HashMap<BlobHash, Entry>,
    queue: VecDeque<Use>,
    /// Active-read pin refcounts.
    pinned: HashMap<BlobHash, u32>,
    /// Blobs durable in R2 (eligible for eviction under `EvictionPolicy::DurableOnly`).
    confirmed_in_r2: HashSet<BlobHash>,
    next_gen: u64,
    total_bytes: u64,
}

impl Default for LruState {
    fn default() -> Self {
        Self::new()
    }
}

impl LruState {
    pub fn new() -> Self {
        Self {
            entries: HashMap::new(),
            queue: VecDeque::new(),
            pinned: HashMap::new(),
            confirmed_in_r2: HashSet::new(),
            next_gen: 1,
            total_bytes: 0,
        }
    }

    pub fn total_bytes(&self) -> u64 {
        self.total_bytes
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn contains(&self, hash: &BlobHash) -> bool {
        self.entries.contains_key(hash)
    }

    pub fn is_confirmed_in_r2(&self, hash: &BlobHash) -> bool {
        self.confirmed_in_r2.contains(hash)
    }

    fn compact_queue_if_needed(&mut self) {
        if self.queue.len() > self.entries.len().max(64) * 4 {
            self.queue.retain(|u| {
                self.entries
                    .get(&u.hash)
                    .is_some_and(|e| e.generation == u.generation)
            });
        }
    }

    pub fn touch(&mut self, hash: &BlobHash) -> bool {
        if let Some(entry) = self.entries.get_mut(hash) {
            let g = self.next_gen;
            self.next_gen += 1;
            entry.generation = g;
            self.queue.push_back(Use {
                hash: *hash,
                generation: g,
            });
            self.compact_queue_if_needed();
            true
        } else {
            false
        }
    }

    pub fn insert(&mut self, hash: BlobHash, size: u64, durability: Durability) {
        let g = self.next_gen;
        self.next_gen += 1;
        let entry = Entry {
            size,
            generation: g,
        };
        let existed = if let Some(old) = self.entries.insert(hash, entry) {
            self.total_bytes = self.total_bytes.saturating_sub(old.size);
            true
        } else {
            false
        };
        self.total_bytes += size;
        match durability {
            Durability::InR2 => {
                self.confirmed_in_r2.insert(hash);
            }
            Durability::LocalOnly if !existed => {
                self.confirmed_in_r2.remove(&hash);
            }
            Durability::LocalOnly => {}
        }
        self.queue.push_back(Use {
            hash,
            generation: g,
        });
        self.compact_queue_if_needed();
    }

    pub fn mark_confirmed_in_r2(&mut self, hash: BlobHash) {
        self.confirmed_in_r2.insert(hash);
    }

    pub fn pin(&mut self, hash: BlobHash) {
        *self.pinned.entry(hash).or_insert(0) += 1;
    }

    pub fn unpin(&mut self, hash: BlobHash) {
        if let Some(count) = self.pinned.get_mut(&hash) {
            if *count <= 1 {
                self.pinned.remove(&hash);
            } else {
                *count -= 1;
            }
        }
    }

    pub fn evict_over(
        &mut self,
        max_bytes: u64,
        protect: Option<BlobHash>,
        policy: EvictionPolicy,
    ) -> Vec<Evicted> {
        let mut evicted = Vec::new();
        let mut deferred = Vec::new();
        while self.total_bytes > max_bytes {
            let Some(used) = self.queue.pop_front() else {
                break;
            };
            let Some(&entry) = self.entries.get(&used.hash) else {
                continue;
            };
            if entry.generation != used.generation {
                continue;
            }
            let hash = used.hash;
            // Never evict a protected blob, a pinned active-read blob, or an unconfirmed local write.
            if Some(hash) == protect
                || self.pinned.contains_key(&hash)
                || (policy == EvictionPolicy::DurableOnly && !self.confirmed_in_r2.contains(&hash))
            {
                deferred.push(used);
                continue;
            }
            self.entries.remove(&hash);
            self.confirmed_in_r2.remove(&hash);
            self.total_bytes = self.total_bytes.saturating_sub(entry.size);
            evicted.push(Evicted {
                hash,
                size: entry.size,
            });
        }
        for item in deferred {
            self.queue.push_front(item);
        }
        evicted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hash(id: u8) -> BlobHash {
        BlobHash([id; 32])
    }

    #[test]
    fn evicted_blob_reinserted_as_local_only_is_not_evicted_under_durable_only() {
        let mut lru = LruState::new();
        let h1 = hash(1);
        let h2 = hash(2);
        let h3 = hash(3);

        // h1 was previously in R2 and later evicted (e.g., before remote GC deleted it).
        lru.insert(h1, 100, Durability::InR2);
        lru.insert(h2, 100, Durability::InR2);
        let evicted = lru.evict_over(100, Some(h2), EvictionPolicy::DurableOnly);
        assert_eq!(evicted.len(), 1);
        assert_eq!(evicted[0].hash, h1);

        // Later, h1 is written locally via store_bytes (LocalOnly, R2 upload not yet confirmed).
        lru.insert(h1, 100, Durability::LocalOnly);
        // Another durable blob arrives and pushes total_bytes over cap.
        lru.insert(h3, 100, Durability::InR2);
        let evicted2 = lru.evict_over(100, Some(h3), EvictionPolicy::DurableOnly);
        assert!(
            !evicted2.iter().any(|e| e.hash == h1),
            "LocalOnly blob h1 must not be evicted due to stale confirmed_in_r2 state"
        );
        assert!(lru.contains(&h1));
    }

    #[test]
    fn repeated_touches_below_cap_keep_queue_bounded() {
        let mut lru = LruState::new();
        let h1 = hash(1);
        lru.insert(h1, 64, Durability::InR2);
        for _ in 0..10_000 {
            assert!(lru.touch(&h1));
        }
        assert!(
            lru.queue.len() <= 512,
            "LruState::queue grew unbounded to {} entries on repeated cache hits",
            lru.queue.len()
        );
    }
}
