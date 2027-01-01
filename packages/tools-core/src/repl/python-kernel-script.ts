import { PYTHON_PRINTING } from './python-printing.ts';

export const PTC_FRAME_PREFIX = '__GV_PTC_JSONRPC__:';

/** What is longer isn't sent with the answer but printed. */
const MOST_IN_ANSWER_CHARS = 64 * 1024;

/**
 * Persistent isolated Python 3 REPL bootstrap communicating with the host via
 * nonce-authenticated newline-delimited JSON-RPC 2.0 over duplicated private control FDs, so guest
 * code cannot spoof `eval.result`.
 *
 * What a script prints goes to the pipe for errors as it is, without a limit and at once, so that it is there also when the
 * script has to be stopped. After each script a mark is written there.
 */
export const PYTHON_PTC_KERNEL_BOOTSTRAP = `${PYTHON_PRINTING}
def _gv_boot():
    import _thread
    import ast
    import json
    import math
    import os
    import select
    import signal
    import sys
    import time
    import traceback
    import warnings

    # A script can put something else in its place.
    now = time.monotonic
    ctrl_out = os.dup(1)
    ctrl_in = os.dup(0)
    printed_fd = os.dup(2)
    nothing = os.open(os.devnull, os.O_RDONLY)
    os.dup2(nothing, 0)
    os.close(nothing)
    printed = _gv_printing()
    # What the kernel itself prints. No script gets it, and none can close it.
    own = printed(printed_fd)
    out = None

    def _take_over():
        # Whatever a script did to the places it prints to ends with it. The programs it starts print there too.
        # Each script has a stream of its own: something that an earlier one has put around its stream closes it when it goes.
        nonlocal out
        os.dup2(printed_fd, 1)
        os.dup2(printed_fd, 2)
        out = printed(1)
        sys.stdout = sys.__stdout__ = sys.stderr = sys.__stderr__ = out

    def _flush():
        # What the script itself has put before them, and what holds something back.
        for stream in (sys.stdout, sys.stderr, out):
            try:
                stream.flush()
            except Exception:
                pass

    kernel = os.getpid()
    is_running = False
    is_stopped = False

    def _end_if_copy(exc=None):
        # A copy of this process that a script has made with os.fork ends with the script. Only the kernel answers.
        if os.getpid() == kernel:
            return
        status = 0
        if isinstance(exc, SystemExit) and (exc.code is None or isinstance(exc.code, int)):
            status = exc.code or 0
        elif exc is not None:
            traceback.print_exception(type(exc), exc, exc.__traceback__)
            status = 1
        _flush()
        os._exit(status & 255)

    def _on_end(signum, frame):
        if os.getpid() == kernel:
            _flush()
        signal.signal(signum, signal.SIG_DFL)
        os.kill(os.getpid(), signum)

    def _stop():
        _flush()
        try:
            os.write(printed_fd, printed_mark)
        except OSError:
            pass
        # Now the host ends it, together with the programs that the script has started. If the host is gone, nobody does.
        time.sleep(5)
        os._exit(0)

    def _watch_host():
        # When the host closes its end, the script is to be stopped, whatever it is doing. A thread needs no signal for that,
        # which a script could have taken for itself, and the copies that a script makes of this process don't have it.
        nonlocal is_stopped
        try:
            if hasattr(select, "kqueue"):
                queue = select.kqueue()
                wanted = [select.kevent(ctrl_in, select.KQ_FILTER_READ, select.KQ_EV_ADD | select.KQ_EV_CLEAR)]
                while not any(event.flags & select.KQ_EV_EOF for event in queue.control(wanted, 1)):
                    wanted = None
            else:
                poll = select.poll()
                poll.register(ctrl_in, getattr(select, "POLLRDHUP", 0))
                poll.poll()
        except Exception:
            return
        # Between two scripts it ends by itself, and does what was to be done at the end.
        is_stopped = True
        if is_running:
            _stop()

    _take_over()
    signal.signal(signal.SIGTERM, _on_end)
    try:
        _thread.start_new_thread(_watch_host, ())
    except RuntimeError:
        # There is still the signal.
        pass
    # That thread holds nothing that a copy of the process would wait for.
    warnings.filterwarnings("ignore", "This process .* is multi-threaded, use of fork", DeprecationWarning)

    class _Host:
        # The way to the host, which all threads of a script can use at once. One of those that wait reads for all of them.
        def __init__(self):
            # Set as soon as there are copies of this process, which use the same way and take turns.
            self.lock_file = None
            self.start_clock()
            self.start()

        def start(self):
            self.guard = _thread.RLock()
            self.writing = _thread.RLock()
            # What a thread waits for, with what wakes it
            self.waiting = {}
            self.answers = {}
            self.reader = None
            self.unread = bytearray()
            self.searched = 0
            self.is_gone = False
            self.last_id = os.getpid() << 20

        def start_clock(self):
            # The time of the script itself, without what its tools take. The host can't tell the two apart when it is busy.
            self.clock = {"calls": 0, "ran": 0, "since": now()}

        def start_call(self):
            with self.guard:
                clock = self.clock
                if clock["calls"] == 0:
                    clock["ran"] += now() - clock["since"]
                clock["calls"] += 1
                self.last_id += 1
                return self.last_id, clock

        def end_call(self, clock):
            with self.guard:
                clock["calls"] -= 1
                clock["since"] = now()

        def before_copy(self):
            with self.guard:
                if self.lock_file is None:
                    import fcntl
                    import tempfile
                    self.lockf = fcntl.lockf
                    self.taken, self.free = fcntl.LOCK_EX, fcntl.LOCK_UN
                    self.lock_file = os.memfd_create("turns") if hasattr(os, "memfd_create") else tempfile.TemporaryFile()
                    if self.waiting:
                        self.lockf(self.lock_file, self.taken)

        def after_copy(self):
            # The other threads are not in the copy, nor is what they wait for.
            if self.clock["calls"] > 0:
                self.clock.update(calls=0, since=now())
            self.start()

        def read_line(self):
            while True:
                end = self.unread.find(b"\\n", self.searched)
                if end >= 0:
                    line = self.unread[:end]
                    del self.unread[:end + 1]
                    self.searched = 0
                    return line
                self.searched = len(self.unread)
                more = os.read(ctrl_in, 65536)
                if not more:
                    return None
                self.unread += more

        def read_message(self):
            line = self.read_line()
            if line is None:
                self.is_gone = True
                return
            try:
                message = json.loads(line[len(frame_prefix):] if line.startswith(frame_prefix) else line)
            except ValueError:
                # The end of an answer that another copy no longer waited for
                return
            wanted_by = "script" if "method" in message else message.get("id")
            with self.guard:
                wake = self.waiting.get(wanted_by)
                if wake is not None:
                    self.answers[wanted_by] = message
                    if wake.locked():
                        wake.release()

        def ask(self, key, text):
            # None when the host is gone
            me = _thread.get_ident()
            with self.guard:
                if self.reader == me:
                    raise RuntimeError("A signal handler can't call a tool while the script waits for another one")
                if self.lock_file is not None and not self.waiting:
                    self.lockf(self.lock_file, self.taken)
                wake = self.waiting[key] = _thread.allocate_lock()
                wake.acquire()
            try:
                left = memoryview((text + "\\n").encode("utf-8", "backslashreplace"))
                with self.writing:
                    while left:
                        left = left[os.write(ctrl_out, left):]
                while True:
                    with self.guard:
                        if self.reader is None:
                            self.reader = me
                    if self.reader == me:
                        while key not in self.answers and not self.is_gone:
                            self.read_message()
                    if key in self.answers or self.is_gone:
                        return self.answers.get(key)
                    wake.acquire()
            finally:
                with self.guard:
                    del self.waiting[key]
                    self.answers.pop(key, None)
                    if self.reader == me:
                        self.reader = None
                    if self.reader is None:
                        for other, wake in self.waiting.items():
                            if other not in self.answers:
                                if wake.locked():
                                    wake.release()
                                break
                    if self.lock_file is not None and not self.waiting:
                        self.unread.clear()
                        self.searched = 0
                        self.lockf(self.lock_file, self.free)

    frame_prefix = ${JSON.stringify(PTC_FRAME_PREFIX)}.encode("utf-8")
    host = _Host()
    if hasattr(os, "register_at_fork"):
        os.register_at_fork(before=host.before_copy, after_in_child=host.after_copy)

    init_line = host.read_line()
    if init_line is None:
        return
    init_cfg = json.loads(init_line)
    eval_prefix = str(init_cfg["evalPrefix"])
    tool_prefix = str(init_cfg["toolPrefix"])
    printed_mark = str(init_cfg["printedMark"]).encode("utf-8")

    def _to_jsonable(val, depth=0):
        if depth > 16:
            return repr(val)
        if isinstance(val, float):
            f = float(val)
            return f if math.isfinite(f) else repr(f)
        if val is None or isinstance(val, (bool, int, str)):
            return val
        if isinstance(val, (list, tuple)):
            return [_to_jsonable(x, depth + 1) for x in val]
        if isinstance(val, dict):
            return {str(k): _to_jsonable(v, depth + 1) for k, v in val.items()}
        return repr(val)

    class _NoJson(TypeError):
        pass

    def _to_argument(val, outer=()):
        # A value for a tool. The printed form of one that JSON has no form for would be another value, which the tool takes for the
        # right one.
        if val is None or isinstance(val, (bool, int, str)):
            return val
        if isinstance(val, float):
            # Those that aren't finite go as the texts nan and inf, as they are written everywhere.
            return float(val) if math.isfinite(val) else repr(float(val))
        if isinstance(val, os.PathLike):
            return os.fsdecode(val)
        kind = type(val)
        if isinstance(val, (list, tuple, set, frozenset, dict)):
            if any(val is one for one in outer):
                raise _NoJson(f"a {kind.__name__} that contains itself")
            inner = (*outer, val)
            if not isinstance(val, dict):
                return [_to_argument(one, inner) for one in val]
            if any(isinstance(key, bytes) for key in val):
                raise _NoJson("a dict with a key of the type bytes")
            return {key if isinstance(key, str) else str(key): _to_argument(one, inner) for key, one in val.items()}
        if hasattr(kind, "isoformat"):
            return val.isoformat()
        if hasattr(kind, "tolist") and kind is not memoryview:
            # Numbers and arrays of NumPy, columns of pandas
            return _to_argument(val.tolist(), outer)
        raise _NoJson(f"a value of the type {kind.__name__}")

    def _make_tool_bridge(t_prefix, to_argument, host):
        def _call_tool(name, args=None):
            if not isinstance(name, str) or not name.strip():
                raise ValueError("call_tool requires a non-empty string tool name")
            if args is None:
                args = {}
            if not isinstance(args, dict):
                raise ValueError("call_tool args must be a dict")
            given = {}
            for key, val in args.items():
                try:
                    given[str(key)] = to_argument(val)
                except _NoJson as exc:
                    raise TypeError(f'{name} was not called: its argument "{key}" contains {exc}, which JSON has no form for. Make a text, a number, a list or a dict of it.') from None
            call_id, clock = host.start_call()
            try:
                answer = host.ask(call_id, t_prefix + json.dumps({
                    "jsonrpc": "2.0",
                    "id": call_id,
                    "method": "tool.call",
                    "params": {"name": name, "args": given, "ranMs": round(clock["ran"] * 1000)},
                }, ensure_ascii=False, separators=(",", ":"), allow_nan=False))
            finally:
                host.end_call(clock)
            if answer is None:
                raise RuntimeError("Host closed Python PTC channel during tool call")
            error = answer.get("error")
            if error is not None:
                raise RuntimeError(error.get("message", "Tool call failed") if isinstance(error, dict) else str(error))
            return answer.get("result")

        class _ToolsProxy:
            def __getattr__(self, tool_name):
                if tool_name.startswith("__"):
                    raise AttributeError(tool_name)
                def _invoke(args_dict=None, **kwargs):
                    payload = {}
                    if isinstance(args_dict, dict):
                        payload.update(args_dict)
                    elif args_dict is not None:
                        raise TypeError("Positional argument to tools.<name>() must be a dict")
                    payload.update(kwargs)
                    return _call_tool(tool_name, payload)
                return _invoke

        return _call_tool, _ToolsProxy()

    call_tool_fn, tools_proxy = _make_tool_bridge(tool_prefix, _to_argument, host)
    user_ns = {"__builtins__": __builtins__, "__name__": "__main__", "call_tool": call_tool_fn, "tools": tools_proxy}
    always_there = user_ns.copy()
    start = (dict(os.environ), sys.path[:])
    passing = None

    def _pass(params):
        # Variables go to the other program of the chat or come from it. The code for that is only here once it is needed.
        nonlocal passing
        try:
            if passing is None:
                module = type(sys)("_gv_passing")
                vars(module).update(user_ns=user_ns, known={"call_tool": call_tool_fn, "tools": tools_proxy, "globals": user_ns}, start=start)
                sys.modules[module.__name__] = module
                exec(compile(params["source"], "<python-ptc-passing>", "exec"), vars(module))
                passing = module
            return getattr(passing, params["do"])(**params["about"])
        except BaseException as exc:
            return {"error": "".join(traceback.format_exception_only(type(exc), exc)).strip()}

    def _run(code):
        tree = ast.parse(code, filename="<python-ptc>", mode="exec")
        if not (tree.body and isinstance(tree.body[-1], ast.Expr)):
            exec(compile(tree, "<python-ptc>", "exec"), user_ns, user_ns)
            return None
        last_expr = tree.body.pop()
        if tree.body:
            exec(compile(tree, "<python-ptc>", "exec"), user_ns, user_ns)
        expr_mod = ast.Expression(body=last_expr.value)
        ast.fix_missing_locations(expr_mod)
        return eval(compile(expr_mod, "<python-ptc>", "eval"), user_ns, user_ns)

    def _answer(code):
        # The answer, and what is too long to be in it
        try:
            returned = _run(code)
            _end_if_copy()
            value = _to_jsonable(returned)
            if value is None:
                return {"ok": True}, None
            text = json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)
            if len(text) <= ${MOST_IN_ANSWER_CHARS}:
                return {"ok": True, "result": value}, None
            return {"ok": True}, value if isinstance(value, str) else text
        except BaseException as exc:
            _end_if_copy(exc)
            if isinstance(exc, SystemExit) and exc.code in (None, 0):
                return {"ok": True}, None
            error = "".join(traceback.format_exception_only(type(exc), exc)).strip() or "Python execution failed"
            if len(error) <= ${MOST_IN_ANSWER_CHARS}:
                return {"ok": False, "error": error}, None
            return {"ok": False, "error": error[:2000] + "\\n[This is the beginning of the error. All of it is at the end of the output.]"}, error

    def _handle_eval(params):
        nonlocal is_running
        is_running = True
        if is_stopped:
            _stop()
        code = params.get("code", "")
        bindings = params.get("bindings")
        if passing is not None:
            passing.begin(code, bindings or (), params.get("number"))
        host.start_clock()
        given = bindings if isinstance(bindings, dict) else {}
        if "__builtins__" in given:
            answer, too_long = {"ok": False, "error": "Nothing was run: Python keeps its own functions in __builtins__. Give that value another name."}, None
        else:
            user_ns.update(given)
            answer, too_long = _answer(code)
            # A value with the name of one of these is there for its own script. The next ones call tools with it again.
            for k, v in always_there.items():
                if k in given and user_ns.get(k) is given[k]:
                    user_ns[k] = v
        _flush()
        _take_over()
        if too_long is not None:
            own.write("\\n" + too_long)
        own.buffer.write(printed_mark)
        is_running = False
        return answer

    says = {"method": "ready", "params": {"version": sys.version.split()[0]}}
    while True:
        script = host.ask("script", eval_prefix + json.dumps({"jsonrpc": "2.0", **says}, ensure_ascii=False, separators=(",", ":"), allow_nan=False))
        if script is None:
            break
        does = _pass if script.get("method") == "variables" else _handle_eval
        says = {"id": script.get("id"), "result": does(script.get("params") or {})}

_gv_boot()
`.trim();
