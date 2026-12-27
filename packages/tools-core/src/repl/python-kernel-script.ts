import { PYTHON_PRINTING } from './python-printing.ts';

export const PTC_FRAME_PREFIX = '__GV_PTC_JSONRPC__:';

/** What is longer isn't sent with the answer but printed. */
const MOST_IN_ANSWER_CHARS = 64 * 1024;

/**
 * Persistent isolated Python 3 REPL bootstrap communicating with the host via
 * nonce-authenticated newline-delimited JSON-RPC 2.0 over duplicated private control FDs, so guest
 * code cannot spoof `eval.result` or bypass host-enforced tool-call quotas.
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
    ctrl_out = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8", errors="backslashreplace")
    ctrl_in = os.fdopen(os.dup(0), "r", encoding="utf-8")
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
                wanted = [select.kevent(ctrl_in.fileno(), select.KQ_FILTER_READ, select.KQ_EV_ADD | select.KQ_EV_CLEAR)]
                while not any(event.flags & select.KQ_EV_EOF for event in queue.control(wanted, 1)):
                    wanted = None
            else:
                poll = select.poll()
                poll.register(ctrl_in.fileno(), getattr(select, "POLLRDHUP", 0))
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

    init_line = ctrl_in.readline()
    if not init_line:
        return
    init_cfg = json.loads(init_line)
    eval_prefix = str(init_cfg["evalPrefix"])
    tool_prefix = str(init_cfg["toolPrefix"])
    printed_mark = str(init_cfg["printedMark"]).encode("utf-8")
    legacy_prefix = ${JSON.stringify(PTC_FRAME_PREFIX)}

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

    def _make_tool_bridge(t_prefix, c_in, c_out, to_json):
        state = {"next_id": 1, "calls": 0, "max_calls": 64, "waiting": 0, "ran": 0, "since": now()}

        def _call_tool(name, args=None):
            if not isinstance(name, str) or not name.strip():
                raise ValueError("call_tool requires a non-empty string tool name")
            if args is None:
                args = {}
            if not isinstance(args, dict):
                raise ValueError("call_tool args must be a dict")
            state["calls"] += 1
            if state["calls"] > state["max_calls"]:
                raise RuntimeError(f"Python PTC tool call limit ({state['max_calls']}) exceeded")
            call_id = state["next_id"]
            state["next_id"] += 1
            args = to_json(args)
            # The time of the script itself, without what its tools take. The host can't tell the two apart when it is busy.
            if state["waiting"] == 0:
                state["ran"] += now() - state["since"]
            state["waiting"] += 1
            try:
                c_out.write(t_prefix + json.dumps({
                    "jsonrpc": "2.0",
                    "id": call_id,
                    "method": "tool.call",
                    "params": {"name": name, "args": args, "ranMs": round(state["ran"] * 1000)},
                }, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\\n")
                c_out.flush()
                while True:
                    line = c_in.readline()
                    if not line:
                        raise RuntimeError("Host closed Python PTC channel during tool call")
                    line = line.strip()
                    if not line:
                        continue
                    if line.startswith(legacy_prefix):
                        line = line[len(legacy_prefix):]
                    msg = json.loads(line)
                    if msg.get("id") == call_id:
                        if "error" in msg and msg["error"] is not None:
                            err_obj = msg["error"]
                            err_msg = err_obj.get("message", "Tool call failed") if isinstance(err_obj, dict) else str(err_obj)
                            raise RuntimeError(err_msg)
                        return msg.get("result")
            finally:
                state["waiting"] -= 1
                state["since"] = now()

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

        return _call_tool, _ToolsProxy(), state

    call_tool_fn, tools_proxy, tool_state = _make_tool_bridge(tool_prefix, ctrl_in, ctrl_out, _to_jsonable)
    user_ns = {"__builtins__": __builtins__, "__name__": "__main__", "call_tool": call_tool_fn, "tools": tools_proxy}

    def _send_eval(obj):
        ctrl_out.write(eval_prefix + json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\\n")
        ctrl_out.flush()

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

    def _handle_eval(req_id, params):
        nonlocal is_running
        is_running = True
        if is_stopped:
            _stop()
        code = params.get("code", "")
        bindings = params.get("bindings")
        max_calls = params.get("maxToolCalls")
        if isinstance(max_calls, int) and max_calls > 0:
            tool_state["max_calls"] = max_calls
        tool_state.update(calls=0, ran=0, since=now())
        if isinstance(bindings, dict):
            for k, v in bindings.items():
                if isinstance(k, str) and not (k.startswith("__") and k.endswith("__")) and k not in ("call_tool", "tools"):
                    user_ns[k] = v
        answer, too_long = _answer(code)
        _flush()
        _take_over()
        if too_long is not None:
            own.write("\\n" + too_long)
        own.buffer.write(printed_mark)
        _send_eval({"jsonrpc": "2.0", "id": req_id, "result": answer})
        is_running = False

    _send_eval({"jsonrpc": "2.0", "method": "ready", "params": {"version": sys.version.split()[0]}})

    while True:
        raw_line = ctrl_in.readline()
        if not raw_line:
            break
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith(legacy_prefix):
            line = line[len(legacy_prefix):]
        try:
            req = json.loads(line)
        except Exception:
            continue
        if req.get("method") == "eval":
            _handle_eval(req.get("id"), req.get("params") or {})

_gv_boot()
`.trim();
