//! Ports of this computer at which the app shows the pages of dev servers of another one. Only this computer can reach
//! them. What comes there is handed to a window, which carries it over its own connection to the other computer: that one
//! lets in only who has got a key from it, and answers everybody else with a page that says so.

use std::collections::HashMap;
use std::future::{poll_fn, Future};
use std::io::{Error, ErrorKind};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::pin::pin;
use std::sync::{Arc, Mutex as StdMutex, MutexGuard, PoisonError};
use std::task::Poll;
use std::time::Duration;

use tauri::ipc::{InvokeBody, Request, Response};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Mutex};
use tokio::time::{sleep, timeout};

const PIECE_BYTES: usize = 64 * 1024;
const CONNECTION_HEADER: &str = "connection-id";

/// The window asks again after that. If WebKit gave up a longer wait by itself, all calls of the page would go another,
/// slower way from then on.
const WAIT: Duration = Duration::from_secs(20);

/// Whoever waits for something hears that it is over when this is dropped.
type Open = watch::Sender<()>;

struct Port {
    /// The dev server it is for, with the computer that one runs on.
    server: String,
    listeners: Arc<Vec<TcpListener>>,
    windows: HashMap<String, Open>,
}

struct Connection {
    window: String,
    port: u16,
    from_browser: Arc<Mutex<OwnedReadHalf>>,
    to_browser: Arc<Mutex<OwnedWriteHalf>>,
    open: Open,
}

#[derive(Default)]
struct Ports {
    last_id: u32,
    ports: HashMap<u16, Port>,
    connections: HashMap<u32, Connection>,
}

static PORTS: StdMutex<Option<Ports>> = StdMutex::new(None);

fn with_ports<T>(work: impl FnOnce(&mut Ports) -> T) -> T {
    let mut ports: MutexGuard<'_, Option<Ports>> = PORTS.lock().unwrap_or_else(PoisonError::into_inner);
    work(ports.get_or_insert_with(Ports::default))
}

/// Nothing once `open` has been dropped.
async fn while_open<T>(mut open: watch::Receiver<()>, work: impl Future<Output = T>) -> Option<T> {
    let mut over = pin!(open.changed());
    let mut work = pin!(work);
    poll_fn(|cx| {
        if over.as_mut().poll(cx).is_ready() {
            return Poll::Ready(None);
        }
        work.as_mut().poll(cx).map(Some)
    })
    .await
}

/// A browser takes `localhost` for either address, so both belong to the preview, if this computer has both.
async fn listen(port: u16) -> std::io::Result<Vec<TcpListener>> {
    let mut listeners = Vec::new();
    for address in [IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)] {
        // There a program can listen at one address of a port that another one has for all of them.
        if cfg!(target_os = "macos") && TcpStream::connect((address, port)).await.is_ok() {
            return Err(Error::from(ErrorKind::AddrInUse));
        }
        match TcpListener::bind((address, port)).await {
            Ok(listener) => listeners.push(listener),
            Err(err) if address.is_ipv4() || err.kind() == ErrorKind::AddrInUse => return Err(err),
            Err(_) => {}
        }
    }
    Ok(listeners)
}

/// Gives `window` the port that `server` has here, or the next free one from `wanted` on that is none of `others`.
pub async fn open_port(window: &str, server: &str, wanted: u16, others: &[u16]) -> Result<u16, String> {
    let known = with_ports(|all| {
        let (number, port) = all.ports.iter_mut().find(|(_, port)| port.server == server)?;
        port.windows.insert(window.to_string(), watch::channel(()).0);
        Some(*number)
    });
    if let Some(number) = known {
        return Ok(number);
    }
    for number in wanted.max(1)..=u16::MAX {
        if others.contains(&number) {
            continue;
        }
        match listen(number).await {
            Ok(listeners) => {
                let port = Port {
                    server: server.to_string(),
                    listeners: Arc::new(listeners),
                    windows: HashMap::from([(window.to_string(), watch::channel(()).0)]),
                };
                with_ports(|all| all.ports.insert(number, port));
                return Ok(number);
            }
            Err(err) if matches!(err.kind(), ErrorKind::AddrInUse | ErrorKind::PermissionDenied) => {}
            Err(err) => return Err(format!("This computer opens no port for the preview: {err}")),
        }
    }
    Err("No port is free on this computer for the preview.".to_string())
}

const GONE: &str = "This is closed.";

/// The next connection that a browser opens there, or nothing if none came for a while.
pub async fn next_connection(window: &str, number: u16) -> Result<Option<u32>, String> {
    let (listeners, open) = with_ports(|all| {
        let port = all.ports.get(&number)?;
        Some((port.listeners.clone(), port.windows.get(window)?.subscribe()))
    })
    .ok_or(GONE)?;
    let accepted = timeout(WAIT, while_open(open, async {
        let mut waiting: Vec<_> = listeners.iter().map(|listener| Box::pin(listener.accept())).collect();
        poll_fn(|cx| {
            waiting
                .iter_mut()
                .find_map(|one| match one.as_mut().poll(cx) {
                    Poll::Ready(accepted) => Some(accepted),
                    Poll::Pending => None,
                })
                .map_or(Poll::Pending, Poll::Ready)
        })
        .await
    }))
    .await;
    let Ok(accepted) = accepted else {
        return Ok(None);
    };
    // One that was given up before it was taken here is no fault of the port. Without a free file handle it stays there
    // until there is one, and the window would ask for it without a pause.
    let Ok((stream, _)) = accepted.ok_or(GONE)? else {
        sleep(Duration::from_millis(100)).await;
        return Ok(None);
    };
    let _ = stream.set_nodelay(true);
    let (from_browser, to_browser) = stream.into_split();
    Ok(Some(with_ports(|all| {
        all.last_id += 1;
        all.connections.insert(
            all.last_id,
            Connection {
                window: window.to_string(),
                port: number,
                from_browser: Arc::new(Mutex::new(from_browser)),
                to_browser: Arc::new(Mutex::new(to_browser)),
                open: watch::channel(()).0,
            },
        );
        all.last_id
    })))
}

/// What the browser sends, or nothing if it said nothing for a while.
pub async fn read_connection(window: &str, id: u32) -> Result<Vec<u8>, String> {
    let (stream, open) = with_ports(|all| {
        let connection = all.connections.get(&id).filter(|one| one.window == window)?;
        Some((connection.from_browser.clone(), connection.open.subscribe()))
    })
    .ok_or(GONE)?;
    let mut bytes = Vec::with_capacity(PIECE_BYTES);
    match timeout(WAIT, while_open(open, async { stream.lock().await.read_buf(&mut bytes).await })).await {
        Ok(Some(Ok(0)) | None) => Err(GONE.to_string()),
        Ok(Some(Err(err))) => Err(err.to_string()),
        Ok(Some(Ok(_))) | Err(_) => Ok(bytes),
    }
}

/// How many of these bytes the browser had room for, which are none if it took nothing for a while. When there are none to
/// begin with, it hears that nothing more comes.
pub async fn write_connection(window: &str, id: u32, bytes: &[u8]) -> Result<usize, String> {
    let (stream, open) = with_ports(|all| {
        let connection = all.connections.get(&id).filter(|one| one.window == window)?;
        Some((connection.to_browser.clone(), connection.open.subscribe()))
    })
    .ok_or(GONE)?;
    let written = timeout(WAIT, while_open(open, async {
        let mut stream = stream.lock().await;
        if bytes.is_empty() {
            return stream.shutdown().await.map(|()| 0);
        }
        stream.write(bytes).await
    }))
    .await;
    written.map_or(Ok(0), |written| written.ok_or(GONE)?.map_err(|err| err.to_string()))
}

pub fn close_connection(window: &str, id: u32) {
    with_ports(|all| {
        if all.connections.get(&id).is_some_and(|one| one.window == window) {
            all.connections.remove(&id);
        }
    });
}

/// The port stays for as long as another window shows the same preview.
pub fn close_port(window: &str, number: u16) {
    with_ports(|all| {
        all.connections.retain(|_, one| one.window != window || one.port != number);
        let is_unused = all.ports.get_mut(&number).is_some_and(|port| {
            port.windows.remove(window);
            port.windows.is_empty()
        });
        if is_unused {
            all.ports.remove(&number);
        }
    });
}

/// The window was closed, or shows another page.
pub(crate) fn close_ports_of(window: &str) {
    let numbers: Vec<u16> = with_ports(|all| all.ports.iter().filter(|(_, port)| port.windows.contains_key(window)).map(|(number, _)| *number).collect());
    for number in numbers {
        close_port(window, number);
    }
}

#[tauri::command]
pub async fn open_preview_port(window: tauri::WebviewWindow, server: String, wanted: u16, others: Vec<u16>) -> Result<u16, String> {
    open_port(window.label(), &server, wanted, &others).await
}

#[tauri::command]
pub async fn next_preview_connection(window: tauri::WebviewWindow, port: u16) -> Result<Option<u32>, String> {
    next_connection(window.label(), port).await
}

#[tauri::command]
pub async fn read_preview_connection(window: tauri::WebviewWindow, id: u32) -> Result<Response, String> {
    read_connection(window.label(), id).await.map(Response::new)
}

#[tauri::command]
pub async fn write_preview_connection(window: tauri::WebviewWindow, request: Request<'_>) -> Result<usize, String> {
    let id = request
        .headers()
        .get(CONNECTION_HEADER)
        .and_then(|id| id.to_str().ok()?.parse().ok())
        .ok_or("It isn't said which connection this is for.")?;
    match request.body() {
        InvokeBody::Raw(bytes) => write_connection(window.label(), id, bytes).await,
        // An older WebKit hands over no bytes, only numbers.
        InvokeBody::Json(numbers) => {
            let bytes: Vec<u8> = serde_json::from_value(numbers.clone()).map_err(|err| err.to_string())?;
            write_connection(window.label(), id, &bytes).await
        }
    }
}

#[tauri::command]
pub fn close_preview_connection(window: tauri::WebviewWindow, id: u32) {
    close_connection(window.label(), id);
}

#[tauri::command]
pub fn close_preview_port(window: tauri::WebviewWindow, port: u16) {
    close_port(window.label(), port);
}
