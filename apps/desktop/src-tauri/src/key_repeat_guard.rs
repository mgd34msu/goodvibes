//! The keys of a menu item do one thing for one press, however long they are held down. The system repeats a held key, and
//! would open a new window with each repetition.
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

/// The key that was pressed last.
static KEY: AtomicU32 = AtomicU32::new(0);
/// Whether a menu item was chosen since.
static IS_SPENT: AtomicBool = AtomicBool::new(false);

/// To be called when a menu item was chosen that is only wanted once.
pub fn spend() {
    IS_SPENT.store(true, Ordering::Relaxed);
}

/// To be called for every key that goes down. True when it was held since it chose a menu item, and goes nowhere any more.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn is_spent(key: u32, is_repeated: bool) -> bool {
    if KEY.swap(key, Ordering::Relaxed) != key || !is_repeated {
        IS_SPENT.store(false, Ordering::Relaxed);
    }
    IS_SPENT.load(Ordering::Relaxed)
}

/// To be called once, on the main thread.
#[cfg(target_os = "linux")]
pub fn watch() {
    use gtk::gdk::{Event, EventKey, EventType};
    use std::cell::Cell;

    /// Longer than a system waits before it repeats a key. The key was let go in another program then.
    const LET_GO_MS: u32 = 2_000;
    // The key that is down, and when that was heard last. The system doesn't say which presses are repeated ones.
    let down: Cell<Option<(u32, u32)>> = Cell::new(None);
    Event::set_handler(Some(move |event: &mut Event| {
        if let Some(pressed) = event.downcast_ref::<EventKey>() {
            let key = u32::from(pressed.hardware_keycode());
            let time = pressed.time();
            let is_same = down.get().is_some_and(|(code, _)| code == key);
            if event.event_type() == EventType::KeyRelease {
                if is_same {
                    down.set(None);
                }
            } else {
                let is_repeated = is_same && down.get().is_some_and(|(_, last)| time.wrapping_sub(last) < LET_GO_MS);
                down.set(Some((key, time)));
                if is_spent(key, is_repeated) {
                    return;
                }
            }
        }
        gtk::main_do_event(event);
    }));
}

/// To be called once, on the main thread.
#[cfg(target_os = "macos")]
pub fn watch() {
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    /// `NSEventMaskKeyDown`
    const KEY_DOWN: usize = 1 << 10;
    // An event that isn't given back goes nowhere.
    let handler = RcBlock::new(|event: *mut AnyObject| -> *mut AnyObject {
        // SAFETY: AppKit calls this on the main thread with a key event, which has both.
        let (key, is_repeated): (u16, bool) = unsafe { (msg_send![event, keyCode], msg_send![event, isARepeat]) };
        if is_spent(u32::from(key), is_repeated) {
            std::ptr::null_mut()
        } else {
            event
        }
    });
    // SAFETY: the mask and the block have the types that `NSEvent` asks for. AppKit keeps a copy of the block.
    let watcher: Option<Retained<AnyObject>> = unsafe {
        msg_send![class!(NSEvent), addLocalMonitorForEventsMatchingMask: KEY_DOWN, handler: &*handler]
    };
    // It is there for as long as the app runs.
    std::mem::forget(watcher);
}
