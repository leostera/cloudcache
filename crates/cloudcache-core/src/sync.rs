#[cfg(loom)]
pub use loom::sync::Arc;
#[cfg(loom)]
pub use loom::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

#[cfg(not(loom))]
pub use std::sync::Arc;
#[cfg(not(loom))]
pub use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

pub struct Mutex<T>(
    #[cfg(loom)] loom::sync::Mutex<T>,
    #[cfg(not(loom))] parking_lot::Mutex<T>,
);

impl<T> Mutex<T> {
    pub fn new(v: T) -> Self {
        #[cfg(loom)]
        {
            Self(loom::sync::Mutex::new(v))
        }
        #[cfg(not(loom))]
        {
            Self(parking_lot::Mutex::new(v))
        }
    }

    #[cfg(loom)]
    pub fn lock(&self) -> loom::sync::MutexGuard<'_, T> {
        self.0.lock().expect("loom mutex poisoned")
    }

    #[cfg(not(loom))]
    pub fn lock(&self) -> parking_lot::MutexGuard<'_, T> {
        self.0.lock()
    }
}

pub struct RwLock<T>(
    #[cfg(loom)] loom::sync::RwLock<T>,
    #[cfg(not(loom))] parking_lot::RwLock<T>,
);

impl<T> RwLock<T> {
    pub fn new(v: T) -> Self {
        #[cfg(loom)]
        {
            Self(loom::sync::RwLock::new(v))
        }
        #[cfg(not(loom))]
        {
            Self(parking_lot::RwLock::new(v))
        }
    }

    #[cfg(loom)]
    pub fn read(&self) -> loom::sync::RwLockReadGuard<'_, T> {
        self.0.read().expect("loom rwlock read poisoned")
    }

    #[cfg(not(loom))]
    pub fn read(&self) -> parking_lot::RwLockReadGuard<'_, T> {
        self.0.read()
    }

    #[cfg(loom)]
    pub fn write(&self) -> loom::sync::RwLockWriteGuard<'_, T> {
        self.0.write().expect("loom rwlock write poisoned")
    }

    #[cfg(not(loom))]
    pub fn write(&self) -> parking_lot::RwLockWriteGuard<'_, T> {
        self.0.write()
    }
}
