//! Recent host transcripts. A session reopened after its view released its
//! history, or a turn observed after a refresh, then asks the host only for
//! what changed instead of the whole transcript.
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_ENTRIES: usize = 24;

struct Entry {
    value: Arc<Value>,
    bytes: usize,
    used: u64,
    stored: Instant,
}

#[derive(Default)]
pub(super) struct Snapshots {
    entries: HashMap<(String, String), Entry>,
    bytes: usize,
    clock: u64,
}

pub(super) fn revision(value: &Value) -> Option<u64> {
    value.get("revision").and_then(Value::as_u64)
}

impl Snapshots {
    pub(super) fn get(&mut self, machine: &str, session: &str) -> Option<Arc<Value>> {
        self.get_within(machine, session, Duration::MAX)
    }

    /// The kept copy when it was stored within `max_age`.
    pub(super) fn get_within(
        &mut self,
        machine: &str,
        session: &str,
        max_age: Duration,
    ) -> Option<Arc<Value>> {
        self.clock += 1;
        let clock = self.clock;
        let entry = self
            .entries
            .get_mut(&(machine.to_owned(), session.to_owned()))?;
        if entry.stored.elapsed() > max_age {
            return None;
        }
        entry.used = clock;
        Some(entry.value.clone())
    }

    /// Keeps the newer of the stored and given copies. A transcript too large
    /// to keep is dropped rather than evicting everything else.
    pub(super) fn insert(&mut self, machine: &str, session: &str, value: Arc<Value>) {
        let key = (machine.to_owned(), session.to_owned());
        if self
            .entries
            .get(&key)
            .is_some_and(|entry| revision(&entry.value) > revision(&value))
        {
            return;
        }
        self.remove(machine, session);
        let bytes = serde_json::to_vec(&*value).map_or(usize::MAX, |bytes| bytes.len());
        if bytes > MAX_BYTES / 2 {
            return;
        }
        self.clock += 1;
        self.bytes += bytes;
        self.entries.insert(
            key,
            Entry {
                value,
                bytes,
                used: self.clock,
                stored: Instant::now(),
            },
        );
        while self.bytes > MAX_BYTES || self.entries.len() > MAX_ENTRIES {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.used)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            if let Some(entry) = self.entries.remove(&oldest) {
                self.bytes -= entry.bytes;
            }
        }
    }

    pub(super) fn remove(&mut self, machine: &str, session: &str) {
        if let Some(entry) = self
            .entries
            .remove(&(machine.to_owned(), session.to_owned()))
        {
            self.bytes -= entry.bytes;
        }
    }

    pub(super) fn clear_machine(&mut self, machine: &str) {
        let keys: Vec<_> = self
            .entries
            .keys()
            .filter(|(owner, _)| owner == machine)
            .cloned()
            .collect();
        for (owner, session) in keys {
            self.remove(&owner, &session);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_the_newest_copy_and_evicts_the_least_recent() {
        let mut cache = Snapshots::default();
        cache.insert("m", "a", Arc::new(json!({"revision": 5})));
        cache.insert("m", "a", Arc::new(json!({"revision": 3})));
        assert_eq!(cache.get("m", "a").unwrap()["revision"], 5);
        cache.insert("m", "a", Arc::new(json!({"revision": 6})));
        assert_eq!(cache.get("m", "a").unwrap()["revision"], 6);
        assert!(cache
            .get_within("m", "a", Duration::from_secs(10))
            .is_some());
        std::thread::sleep(Duration::from_millis(2));
        assert!(cache
            .get_within("m", "a", Duration::from_millis(1))
            .is_none());
        for index in 0..MAX_ENTRIES {
            cache.insert("m", &format!("s{index}"), Arc::new(json!({"revision": 1})));
            // "a" stays in use, so the others go first.
            cache.get("m", "a");
        }
        assert!(cache.get("m", "a").is_some());
        assert!(cache.get("m", "s0").is_none());
        assert!(cache.entries.len() <= MAX_ENTRIES);
        cache.clear_machine("m");
        assert!(cache.entries.is_empty());
        assert_eq!(cache.bytes, 0);
    }
}
