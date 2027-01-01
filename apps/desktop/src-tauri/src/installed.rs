//! Which GoodVibes programs this computer has, and which of them is the newest. The app has one of
//! its own, so another one that never answers must not keep it from starting that.
use std::cmp::Reverse;
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::appimage_env;

/// How often whatever has not answered yet is looked at.
const LOOK_EVERY: Duration = Duration::from_millis(100);
/// Whatever nobody holds up has nothing to wait for. In so many looks one after the other, that is
/// no short pause between two steps any more.
const IDLE_LOOKS: u32 = 10;
/// At work means to use at least this part of the time, or to stand in line for a processor.
const WORKING_PART: u32 = 10;
/// So long Linux itself waits for a disk to answer one request.
const DISK_ANSWERS_WITHIN: Duration = Duration::from_secs(30);
/// GoodVibes needs a hundredth of this processor time to say its version. More goes round in circles.
const ENOUGH_WORK: Duration = Duration::from_secs(20);
/// Nobody says his version in more than this.
const LONGEST_ANSWER: u64 = 64 * 1024;

/// What a thread works at, for whoever waits for its answer.
#[derive(Default)]
struct Job {
    /// The number of the thread, where the system lets it be looked at.
    thread: AtomicU32,
    /// The program that is asked, which has a process group of its own.
    program: Mutex<Option<u32>>,
}

impl Job {
    fn program(&self) -> Option<u32> {
        self.program.lock().ok().and_then(|program| *program)
    }

    /// Ends the program that was asked, with all it has started. To be called before its end is
    /// taken note of, as its number may belong to another one afterwards.
    fn end_program(&self) {
        let Some(program) = self.program.lock().ok().and_then(|mut program| program.take()) else {
            return;
        };
        #[cfg(unix)]
        if let Ok(group) = libc::pid_t::try_from(program) {
            // SAFETY: only sends a signal, to the group this app has made for the program.
            unsafe { libc::killpg(group, libc::SIGKILL) };
        }
        #[cfg(not(unix))]
        let _ = program;
    }
}

/// What the threads of a job have used so far, and what they do at the moment.
#[derive(Debug, Default, Clone, Copy)]
struct Look {
    used: Duration,
    /// The time they were ready and no processor was free.
    in_line: Duration,
    runs: bool,
    /// For a disk, or that can't be told.
    waits: bool,
}

impl Look {
    fn add(&mut self, other: Look) {
        self.used += other.used;
        self.in_line += other.in_line;
        self.runs |= other.runs;
        self.waits |= other.waits;
    }
}

/// `/proc/<pid>/stat` after the name of the program, which can have any character in it.
fn stat_fields(stat: &str) -> impl Iterator<Item = &str> {
    stat.rsplit_once(')').map_or("", |(_, rest)| rest).split_whitespace()
}

fn thread_on_linux(folder: &Path) -> Option<Look> {
    let stat = fs::read_to_string(folder.join("stat")).ok()?;
    let state = stat_fields(&stat).next()?;
    let times = fs::read_to_string(folder.join("schedstat")).unwrap_or_default();
    let mut times = times.split_whitespace().map(|ns| ns.parse().unwrap_or(0));
    let mut next = || Duration::from_nanos(times.next().unwrap_or(0));
    Some(Look { used: next(), in_line: next(), runs: state == "R", waits: state == "D" })
}

/// All the processes of the given groups.
fn groups_on_linux(groups: &[u32]) -> HashMap<u32, Look> {
    let mut looks = HashMap::new();
    for process in fs::read_dir("/proc").into_iter().flatten().flatten() {
        if !process.file_name().to_string_lossy().starts_with(|first: char| first.is_ascii_digit()) {
            continue;
        }
        let Ok(stat) = fs::read_to_string(process.path().join("stat")) else {
            continue;
        };
        let Some(group) = stat_fields(&stat).nth(2).and_then(|group| group.parse::<u32>().ok())
        else {
            continue;
        };
        if !groups.contains(&group) {
            continue;
        }
        let look: &mut Look = looks.entry(group).or_default();
        for thread in fs::read_dir(process.path().join("task")).into_iter().flatten().flatten() {
            look.add(thread_on_linux(&thread.path()).unwrap_or_default());
        }
    }
    looks
}

/// `1:02.34`, and with hours or days in front of it.
fn processor_time(text: &str) -> Duration {
    let text = text.replace('-', ":");
    let seconds = text.split(':').fold(0.0, |sum, part| sum * 60.0 + part.parse().unwrap_or(0.0));
    Duration::try_from_secs_f64(seconds).unwrap_or_default()
}

/// The same from `ps`, for macOS.
fn groups_in_ps(groups: &[u32], said: &str) -> HashMap<u32, Look> {
    let mut looks = HashMap::new();
    for line in said.lines() {
        let mut words = line.split_whitespace();
        let (Some(group), Some(state), Some(time)) = (words.next(), words.next(), words.next()) else {
            continue;
        };
        let Some(group) = group.parse::<u32>().ok().filter(|group| groups.contains(group)) else {
            continue;
        };
        let look: &mut Look = looks.entry(group).or_default();
        look.add(Look {
            used: processor_time(time),
            in_line: Duration::ZERO,
            runs: state.starts_with('R'),
            waits: state.starts_with(['U', 'D']),
        });
    }
    looks
}

fn look_at_groups(groups: &[u32]) -> HashMap<u32, Look> {
    if groups.is_empty() {
        return HashMap::new();
    }
    if cfg!(target_os = "linux") {
        return groups_on_linux(groups);
    }
    Command::new("/bin/ps")
        .args(["-A", "-o", "pgid=,state=,time="])
        .output()
        .map(|out| groups_in_ps(groups, &String::from_utf8_lossy(&out.stdout)))
        .unwrap_or_default()
}

/// Whether a job gets on, from one look to the next.
struct Watch {
    last: Look,
    looked: Instant,
    /// Since when it has not done anything.
    stands: Instant,
    worked: Duration,
    idle_looks: u32,
}

impl Watch {
    fn new(now: Instant) -> Self {
        Self { last: Look::default(), looked: now, stands: now, worked: Duration::ZERO, idle_looks: 0 }
    }

    /// Whether no answer will come any more, as far as can be seen from outside.
    fn has_stopped(&mut self, look: Look, now: Instant) -> bool {
        // What has ended meanwhile is not in the sum any more.
        let used = look.used.saturating_sub(self.last.used);
        let in_line = look.in_line.saturating_sub(self.last.in_line);
        let is_working = look.runs || used + in_line >= (now - self.looked) / WORKING_PART;
        self.last = look;
        self.looked = now;
        self.worked += used;
        if is_working || !used.is_zero() {
            self.stands = now;
        }
        if self.worked >= ENOUGH_WORK {
            return true;
        }
        if is_working || look.waits {
            self.idle_looks = 0;
            return now - self.stands >= DISK_ANSWERS_WITHIN;
        }
        self.idle_looks += 1;
        self.idle_looks >= IDLE_LOOKS
    }
}

/// Has each question answered in a thread of its own, and gives the answers in their order. Waits
/// for a slow one as long as it gets on, and goes on without one that has come to a stop.
fn answers<T: Send + 'static>(
    questions: Vec<impl FnOnce(&Job, &dyn Fn(T)) + Send + 'static>,
) -> Vec<Option<T>> {
    let mut answers: Vec<Option<T>> = questions.iter().map(|_| None).collect();
    let (tell, told) = mpsc::channel();
    let start = Instant::now();
    let mut waiting: Vec<(usize, Arc<Job>, Watch)> = Vec::new();
    for (index, question) in questions.into_iter().enumerate() {
        let job = Arc::new(Job::default());
        let (tell, own) = (tell.clone(), Arc::clone(&job));
        std::thread::spawn(move || {
            #[cfg(target_os = "linux")]
            // SAFETY: has no preconditions.
            own.thread.store(unsafe { libc::gettid() }.unsigned_abs(), Ordering::Relaxed);
            question(&own, &|answer| {
                let _ = tell.send((index, answer));
            });
        });
        waiting.push((index, job, Watch::new(start)));
    }
    drop(tell);

    let mut looked = start;
    while !waiting.is_empty() {
        match told.recv_timeout(LOOK_EVERY.saturating_sub(looked.elapsed())) {
            Ok((index, answer)) => {
                answers[index] = Some(answer);
                waiting.retain(|(other, _, _)| *other != index);
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {}
        }
        let groups: Vec<u32> = waiting.iter().filter_map(|(_, job, _)| job.program()).collect();
        let looks = look_at_groups(&groups);
        looked = Instant::now();
        waiting.retain_mut(|(_, job, watch)| {
            let look = match job.program() {
                Some(program) => looks.get(&program).copied().unwrap_or_default(),
                None => match job.thread.load(Ordering::Relaxed) {
                    0 => Look { waits: true, ..Look::default() },
                    thread => thread_on_linux(&PathBuf::from(format!("/proc/self/task/{thread}")))
                        .unwrap_or_default(),
                },
            };
            let has_stopped = watch.has_stopped(look, looked);
            if has_stopped {
                job.end_program();
            }
            !has_stopped
        });
    }
    answers
}

/// Build ordered candidate `(binary_path, needs_daemon_subcommand)` list for local daemon auto-start.
pub fn daemon_binary_candidates(
    exe_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Vec<(PathBuf, bool)> {
    let mut folders: Vec<PathBuf> = exe_dir.into_iter().map(Path::to_path_buf).collect();
    if let Some(home) = home_dir {
        folders.push(home.join(".goodvibes").join("v4").join("runtime"));
        folders.push(home.join(".goodvibes").join("bin"));
        folders.push(home.join(".local").join("bin"));
    }
    if let Some(paths) = std::env::var_os("PATH") {
        folders.extend(std::env::split_paths(&paths).filter(|path| path.is_absolute()));
    }
    let questions = folders
        .into_iter()
        .map(|folder| {
            move |_: &Job, tell: &dyn Fn(Vec<(PathBuf, bool)>)| {
                let programs = [("goodvibes-daemon", false), ("goodvibes", true)];
                tell(programs
                    .into_iter()
                    .map(|(name, needs_arg)| (folder.join(name), needs_arg))
                    .filter(|(program, _)| program.is_file())
                    .collect());
            }
        })
        .collect();
    answers(questions).into_iter().flatten().flatten().collect()
}

/// Its three numbers, and whether it was released: `4.5.0-rc.1` comes before `4.5.0`.
pub type Version = (u64, u64, u64, bool);

/// The version in `goodvibes 4.5.0` and the like.
pub fn version_in(said: &str) -> Option<Version> {
    let word = said.split_whitespace().last()?.trim_start_matches('v');
    let (numbers, is_release) = match word.split_once('-') {
        Some((numbers, _)) => (numbers, false),
        None => (word.split('+').next()?, true),
    };
    let mut parts = numbers.split('.').map(|part| part.parse::<u64>().ok());
    Some((parts.next()??, parts.next()??, parts.next()??, is_release))
}

/// Has a program say its version. None when it can't be started, or fails. `is_ended` when it is not to go on after that.
fn ask_version(program: &Path, is_ended: bool, job: &Job, tell: &dyn Fn(Option<String>)) {
    let mut command = appimage_env::command(program);
    // The programs up to 4.4.0 run what a `bunfig.toml` names in the folder they are started in.
    command
        .arg("--version")
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let Ok(mut child) = command.spawn() else {
        return tell(None);
    };
    if let Ok(mut program) = job.program.lock() {
        *program = Some(child.id());
    }
    let said = child.stdout.take().and_then(|out| {
        let mut lines = BufReader::new(out.take(LONGEST_ANSWER)).lines().map_while(Result::ok);
        lines.find(|line| version_in(line).is_some())
    });
    match said {
        Some(line) => {
            tell(line.split_whitespace().last().map(|word| word.trim_start_matches('v').to_string()));
            // It may have more to do, or have started something that still holds on to what it writes to.
            if is_ended {
                job.end_program();
            }
            let _ = child.wait();
        }
        None => tell(child.wait().ok().filter(|status| status.success()).map(|_| String::new())),
    }
}

/// What the app in a file says is its version. It is empty for one that ends well without a word, as
/// those up to 4.4.0 do while this one runs. None for one that can't be started, or fails.
pub(crate) fn version_of(app: PathBuf) -> Option<String> {
    // An AppImage has its content mounted until it has ended by itself.
    let ask = move |job: &Job, tell: &dyn Fn(Option<String>)| ask_version(&app, false, job, tell);
    answers(vec![ask]).pop().flatten().flatten()
}

/// The newest one comes first, since an older version can't read data that a newer one has used.
/// Where there are several of the same version, their order stays, and one that doesn't say its
/// version comes last. `own_daemon` came with this app, and has the version `own`.
pub fn newest_first(
    candidates: Vec<(PathBuf, bool)>,
    own_daemon: Option<&Path>,
    own: &str,
) -> Vec<(PathBuf, bool)> {
    let own_daemon = own_daemon.and_then(|program| fs::canonicalize(program).ok());
    let mut programs: Vec<(PathBuf, bool, PathBuf)> = Vec::new();
    for (program, needs_arg) in candidates {
        if let Ok(file) = fs::canonicalize(&program) {
            if !programs.iter().any(|(_, _, known)| *known == file) {
                programs.push((program, needs_arg, file));
            }
        }
    }
    let folder_of = |file: &Path| file.parent().map(Path::to_path_buf).unwrap_or_default();
    let mut folders: Vec<PathBuf> = programs
        .iter()
        .filter(|(_, _, file)| Some(file) != own_daemon.as_ref())
        .map(|(_, _, file)| folder_of(file))
        .collect();
    folders.sort();
    folders.dedup();
    let questions = folders
        .iter()
        .map(|folder| {
            // Only `goodvibes` is asked: a `goodvibes-daemon` of 4.4.0 and earlier would start the service instead.
            let program = folder.join("goodvibes");
            move |job: &Job, tell: &dyn Fn(Option<String>)| ask_version(&program, true, job, tell)
        })
        .collect();
    let versions: HashMap<PathBuf, Option<Version>> = folders
        .into_iter()
        .zip(answers(questions).into_iter().map(|said| version_in(&said.flatten()?)))
        .collect();
    programs.sort_by_key(|(_, _, file)| {
        Reverse(if Some(file) == own_daemon.as_ref() {
            version_in(own)
        } else {
            versions.get(&folder_of(file)).copied().flatten()
        })
    });
    programs
        .into_iter()
        .map(|(program, needs_arg, _)| (program, needs_arg))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_for_slow_ones_and_goes_on_without_stopped_ones() {
        let start = Instant::now();
        let ms = Duration::from_millis;
        // How it goes with the same look every 100 ms, by what changes from one to the next.
        let stops_after = |used: Duration, in_line: Duration, runs: bool, waits: bool| {
            let mut watch = Watch::new(start);
            (1..=1000).find(|n| {
                let look = Look { used: used * *n, in_line: in_line * *n, runs, waits };
                watch.has_stopped(look, start + LOOK_EVERY * *n)
            })
        };
        let none = Duration::ZERO;
        assert_eq!(stops_after(none, none, false, false), Some(IDLE_LOOKS), "it waits for nothing");
        assert_eq!(stops_after(ms(1), none, false, false), Some(IDLE_LOOKS), "it only looks at the clock");
        assert_eq!(stops_after(none, ms(90), false, false), None, "no processor is free for it");
        assert_eq!(stops_after(none, none, true, false), None, "it is still in line for the first time");
        assert_eq!(stops_after(ms(1), none, false, true), None, "a slow disk");
        assert_eq!(stops_after(none, none, false, true), Some(300), "a disk that does not answer");
        assert_eq!(stops_after(ms(100), none, true, false), Some(200), "it goes round in circles");
    }

    #[test]
    fn reads_what_ps_says_on_macos() {
        let said = "  501 S      0:00.10\n   77 Ss     1:02.50\n   77 U+    1:00:00.00\n    7 R      9:00.00\n";
        let looks = groups_in_ps(&[77], said);
        assert_eq!(looks.len(), 1);
        assert_eq!(looks[&77].used, Duration::from_millis(3_662_500));
        assert!(looks[&77].waits && !looks[&77].runs);
    }
}
