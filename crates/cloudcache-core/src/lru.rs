use std::collections::{HashMap, HashSet, VecDeque};

use crate::BlobHash;

pub struct LruState {
    entries: HashMap<BlobHash, (u64, u64)>, // hash -> (size, gen)
    queue: VecDeque<(BlobHash, u64)>,       // (hash, gen)
    pinned: HashMap<BlobHash, u32>,         // active-read pin refcounts
    confirmed_in_r2: HashSet<BlobHash>,     // blobs durable in R2 (eligible for eviction)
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

    pub fn touch(&mut self, hash: &BlobHash) -> bool {
        if let Some((_size, gen_slot)) = self.entries.get_mut(hash) {
            let g = self.next_gen;
            self.next_gen += 1;
            *gen_slot = g;
            self.queue.push_back((*hash, g));
            true
        } else {
            false
        }
    }

    pub fn insert(&mut self, hash: BlobHash, size: u64, durable_in_r2: bool) {
        let g = self.next_gen;
        self.next_gen += 1;
        if let Some((old_size, _)) = self.entries.insert(hash, (size, g)) {
            self.total_bytes = self.total_bytes.saturating_sub(old_size);
        }
        self.total_bytes += size;
        if durable_in_r2 {
            self.confirmed_in_r2.insert(hash);
        }
        self.queue.push_back((hash, g));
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
        require_r2: bool,
    ) -> Vec<(BlobHash, u64)> {
        let mut evicted = Vec::new();
        let mut deferred = Vec::new();
        while self.total_bytes > max_bytes {
            let Some((hash, g)) = self.queue.pop_front() else {
                break;
            };
            let Some(&(size, cur_gen)) = self.entries.get(&hash) else {
                continue;
            };
            if cur_gen != g {
                continue;
            }
            // Never evict a protected blob, a pinned active-read blob, or an unconfirmed local write.
            if Some(hash) == protect
                || self.pinned.contains_key(&hash)
                || (require_r2 && !self.confirmed_in_r2.contains(&hash))
            {
                deferred.push((hash, g));
                continue;
            }
            self.entries.remove(&hash);
            self.total_bytes = self.total_bytes.saturating_sub(size);
            evicted.push((hash, size));
        }
        for item in deferred {
            self.queue.push_front(item);
        }
        evicted
    }
}
