//! Shows notifications of the system, as this app and not as a program it starts, so that one leads back here when it is pressed.

/// What happens when a notification is pressed. It gets what lets a window come to the front then, where the system wants that
/// (Wayland).
pub(crate) type OnPress = Box<dyn FnOnce(Option<String>) + Send>;

pub(crate) fn show(app: &tauri::AppHandle, title: String, body: String, on_press: OnPress) {
    let _ = app.run_on_main_thread(move || system::show(title, body, on_press));
}

fn could_not_show(why: &dyn std::fmt::Display) {
    eprintln!("GoodVibes could not show a notification: {why}");
}

#[cfg(target_os = "linux")]
mod system {
    use super::{could_not_show, OnPress};
    use gtk::gio::{self, BusType, DBusCallFlags, DBusConnection, DBusSignalFlags, SignalSubscription};
    use gtk::glib::{self, prelude::*, Variant};
    use std::cell::{OnceCell, RefCell};
    use std::collections::HashMap;

    const SERVICE: &str = "org.freedesktop.Notifications";
    const PLACE: &str = "/org/freedesktop/Notifications";

    struct Shown {
        on_press: OnPress,
        token: Option<String>,
    }

    thread_local! {
        static SHOWN: RefCell<HashMap<u32, Shown>> = RefCell::default();
        static SIGNALS: OnceCell<SignalSubscription> = const { OnceCell::new() };
    }

    async fn ask(bus: &DBusConnection, method: &str, with: Option<&Variant>) -> Result<Variant, glib::Error> {
        bus.call_future(Some(SERVICE), PLACE, SERVICE, method, with, None, DBusCallFlags::NONE, -1).await
    }

    fn hear(signal: &str, what: &Variant) {
        let Ok(Some(id)) = what.try_child_get::<u32>(0) else { return };
        match signal {
            "ActivationToken" => SHOWN.with_borrow_mut(|shown| {
                if let Some(shown) = shown.get_mut(&id) {
                    shown.token = what.try_child_get(1).ok().flatten();
                }
            }),
            "ActionInvoked" => {
                if let Some(Shown { on_press, token }) = SHOWN.with_borrow_mut(|shown| shown.remove(&id)) {
                    on_press(token);
                }
            }
            "NotificationClosed" => {
                SHOWN.with_borrow_mut(|shown| shown.remove(&id));
            }
            _ => {}
        }
    }

    async fn tell(title: &str, body: &str, on_press: OnPress) -> Result<(), glib::Error> {
        let bus = gio::bus_get_future(BusType::Session).await?;
        SIGNALS.with(|signals| {
            signals.get_or_init(|| {
                bus.subscribe_to_signal(Some(SERVICE), Some(SERVICE), None, Some(PLACE), None, DBusSignalFlags::NONE, |signal| {
                    hear(signal.signal_name, signal.parameters);
                })
            });
        });
        let abilities = ask(&bus, "GetCapabilities", None).await?;
        let abilities: Vec<String> = abilities.try_child_get(0).ok().flatten().unwrap_or_default();
        // There a `<` begins a tag, and what looks like one is left out
        let body = if abilities.iter().any(|ability| ability == "body-markup") {
            glib::markup_escape_text(body)
        } else {
            body.into()
        };
        let hints = HashMap::<String, Variant>::new();
        let note = ("GoodVibes", 0_u32, "", title, body.as_str(), vec!["default", "Open"], hints, -1_i32);
        let id = ask(&bus, "Notify", Some(&note.to_variant())).await?;
        if let Ok(Some(id)) = id.try_child_get::<u32>(0) {
            SHOWN.with_borrow_mut(|shown| shown.insert(id, Shown { on_press, token: None }));
        }
        Ok(())
    }

    pub(super) fn show(title: String, body: String, on_press: OnPress) {
        glib::MainContext::default().spawn_local(async move {
            if let Err(err) = tell(&title, &body, on_press).await {
                could_not_show(&err);
            }
        });
    }
}

/// The notifications macOS has had since 11 are only for signed apps, which this one is not.
#[cfg(target_os = "macos")]
#[allow(deprecated)]
mod system {
    use super::{could_not_show, OnPress};
    use objc2::rc::Retained;
    use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, MainThreadMarker, MainThreadOnly};
    use objc2_foundation::{
        NSBundle, NSString, NSUserNotification, NSUserNotificationCenter, NSUserNotificationCenterDelegate,
    };
    use std::cell::{OnceCell, RefCell};
    use std::collections::HashMap;
    use std::sync::atomic::Ordering;

    thread_local! {
        static SHOWN: RefCell<HashMap<String, OnPress>> = RefCell::default();
        static LISTENER: OnceCell<Retained<Listener>> = const { OnceCell::new() };
    }

    define_class!(
        // SAFETY: NSObject has no rules for classes made from it, and this one has nothing to drop.
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        struct Listener;

        unsafe impl NSObjectProtocol for Listener {}

        unsafe impl NSUserNotificationCenterDelegate for Listener {
            #[unsafe(method(userNotificationCenter:didActivateNotification:))]
            fn did_activate(&self, center: &NSUserNotificationCenter, note: &NSUserNotification) {
                center.removeDeliveredNotification(note);
                let id = note.identifier().map(|id| id.to_string()).unwrap_or_default();
                if let Some(on_press) = SHOWN.with_borrow_mut(|shown| shown.remove(&id)) {
                    on_press(None);
                }
            }

            #[unsafe(method(userNotificationCenter:shouldPresentNotification:))]
            fn should_present(&self, _center: &NSUserNotificationCenter, _note: &NSUserNotification) -> bool {
                true
            }
        }
    );

    impl Listener {
        fn new(main: MainThreadMarker) -> Retained<Self> {
            let this = Self::alloc(main).set_ivars(());
            // SAFETY: this is how NSObject is made.
            unsafe { msg_send![super(this), init] }
        }
    }

    pub(super) fn show(title: String, body: String, on_press: OnPress) {
        let Some(main) = MainThreadMarker::new() else { return };
        if NSBundle::mainBundle().bundleIdentifier().is_none() {
            could_not_show(&"macOS shows them only for an app in a bundle");
            return;
        }
        let center = NSUserNotificationCenter::defaultUserNotificationCenter();
        LISTENER.with(|listener| {
            listener.get_or_init(|| {
                let listener = Listener::new(main);
                // SAFETY: it stays for as long as the app runs.
                unsafe { center.setDelegate(Some(ProtocolObject::from_ref(&*listener))) };
                listener
            });
        });
        let id = format!("{}-{}", std::process::id(), crate::NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed));
        let note = NSUserNotification::new();
        note.setTitle(Some(&NSString::from_str(&title)));
        note.setInformativeText(Some(&NSString::from_str(&body)));
        note.setIdentifier(Some(&NSString::from_str(&id)));
        SHOWN.with_borrow_mut(|shown| shown.insert(id, on_press));
        center.deliverNotification(&note);
    }
}
