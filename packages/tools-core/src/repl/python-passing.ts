/**
 * Python code that passes the variables of a chat's scripts from one Python program to the other: a script that may use the
 * network can't run in the program of one that may not, and still finds what that one has left. A program runs it as a module
 * of its own once the chat has two programs, with these names in it:
 * - `user_ns`: the variables of the scripts
 * - `known`: what every program has for its scripts, by its name
 * - `start`: the environment and the module path it began with
 *
 * Everything goes through one pickle, so that two variables with the same list still have the same list there. What Python
 * itself doesn't pickle because it was made in a script goes along with its code: functions, classes and what is made of them.
 * What can't leave its program, such as a connection, stays there, and whoever asked is told.
 *
 * For Python 3.8 and later. Before that, only plain values go.
 */
export const PYTHON_PASSING = String.raw`
import abc
import builtins
import dis
import enum
import functools
import gc
import importlib
import importlib.util
import io
import marshal
import os
import pickle
import re
import sys
import threading
import types
import warnings
import weakref

VERSION = (sys.version, importlib.util.MAGIC_NUMBER)
# These lie beside the variables of the scripts.
NOT_THEIRS = frozenset(("__builtins__", "__name__", "__annotations__", "__annotate__", "__conditional_annotations__", "__warningregistry__"))
# With one of these, a script can use a variable that it doesn't name.
SEES_ALL = frozenset(("globals", "locals", "vars", "dir", "eval", "exec", "__main__"))

known_ids = {id(value): name for name, value in known.items()}
# The variables here that the other program has taken over since
old = set()
# Which script was the last one that named a variable. When both programs have one of the same name, the later one counts.
named = {}
# The variables that could not go the last time
stayed = set()
# The classes that both programs have. One that comes back is the class it was.
classes = weakref.WeakValueDictionary()
# Settings for modules that no script has loaded here so far
later = {}


# What a script uses

def names_in(code):
    if not code.isascii():
        import unicodedata
        code = unicodedata.normalize("NFKC", code)
    return set(re.findall(r"\w+", code))


def uses(code, bound=()):
    """The names that code reads before it has set them, and those that its functions read and it never sets."""
    set_before, read = set(bound), set()
    for step in dis.get_instructions(code):
        if step.opname in ("STORE_NAME", "STORE_GLOBAL"):
            set_before.add(step.argval)
        elif step.opname in ("LOAD_NAME", "LOAD_GLOBAL", "LOAD_FROM_DICT_OR_GLOBALS", "DELETE_NAME", "DELETE_GLOBAL") and step.argval not in set_before:
            read.add(step.argval)
    for inner in code.co_consts:
        if isinstance(inner, types.CodeType):
            read |= uses(inner) - set_before
    return read


def read_by(code, bound):
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            return uses(compile(code, "<python-ptc>", "exec"), bound)
    except (SyntaxError, ValueError):
        return set()


def codes_behind(value):
    """The code of a function or class of the scripts, with what is wrapped in it."""
    found, seen, todo = [], set(), [value]
    while todo:
        one = todo.pop()
        if id(one) in seen:
            continue
        seen.add(id(one))
        # Not isinstance: something that stands in for another thing says what that is, and can fail with it.
        kind = type(one)
        if kind is types.FunctionType:
            if one.__globals__ is user_ns:
                found.append(one.__code__)
            for cell in one.__closure__ or ():
                try:
                    todo.append(cell.cell_contents)
                except ValueError:
                    pass
        elif kind is types.MethodType:
            todo += [one.__func__, one.__self__]
        elif kind in (staticmethod, classmethod):
            todo.append(one.__func__)
        elif kind is property:
            todo += [one.fget, one.fset, one.fdel]
        elif kind is functools.partial:
            todo += [one.func, *one.args, *one.keywords.values()]
        elif kind is type(cached):
            todo.append(getattr(one, "__wrapped__", None))
        elif issubclass(kind, type):
            if is_by_value(one):
                todo += [*vars(one).values(), *one.__bases__]
        else:
            todo.append(kind)
    return found


def reach(names, have):
    """Which variables are used by whoever reads these names, and which names nothing here has."""
    seen, missing, todo = set(), set(), list(names)
    while todo:
        name = todo.pop()
        if name in seen or name in missing:
            continue
        if name not in have:
            missing.add(name)
            continue
        seen.add(name)
        for code in codes_behind(have[name]):
            todo += uses(code)
    return seen, missing


def is_busy(have):
    """Whether a thread that a script has left running can still change its variables."""
    for thread in threading.enumerate():
        if thread is threading.main_thread():
            continue
        runs = getattr(thread, "_target", None) or getattr(thread, "function", None)
        its = getattr(runs, "__self__", None)
        if is_by_value(type(thread)) or codes_behind(runs) or (its is not None and any(one is its for one in have.values())):
            return True
    return False


# What pickle doesn't take

def is_by_value(thing):
    """Whether it was made in a script, so that no module of another program has it."""
    module, name = getattr(thing, "__module__", None), getattr(thing, "__qualname__", None)
    if not isinstance(module, str) or not isinstance(name, str):
        return False
    if module != "__main__":
        at = sys.modules.get(module)
        for part in name.split("."):
            at = getattr(at, part, None)
        if at is thing:
            return False
    return type(thing) is types.FunctionType or module in ("__main__", "types") or "<locals>" in name


def here(name):
    return known[name]


class Known:
    def __init__(self, name):
        self.name = name

    def __reduce__(self):
        return here, (self.name,)


def make_function(code, place, closure):
    if place is None:
        place = user_ns
    elif isinstance(place, str):
        place = vars(importlib.import_module(place))
    return types.FunctionType(marshal.loads(code), place, None, None, closure)


def finish_function(function, state):
    own, attributes = state
    for name, value in own.items():
        setattr(function, name, value)
    function.__dict__.update(attributes)


def a_function(function):
    place = function.__globals__
    if place is user_ns:
        place = None
    else:
        module = place.get("__name__")
        if isinstance(module, str) and getattr(sys.modules.get(module), "__dict__", None) is place:
            place = module
    own = {name: getattr(function, name) for name in ("__name__", "__qualname__", "__module__", "__doc__", "__defaults__", "__kwdefaults__")}
    if getattr(function, "__annotate__", None) is not None:
        own["__annotate__"] = function.__annotate__
    elif function.__annotations__:
        own["__annotations__"] = function.__annotations__
    if getattr(function, "__type_params__", ()):
        own["__type_params__"] = function.__type_params__
    return make_function, (marshal.dumps(function.__code__), place, function.__closure__), (own, function.__dict__), None, None, finish_function


def make_cell():
    return types.CellType()


def fill_cell(cell, contents):
    for value in contents:
        cell.cell_contents = value


def names_of(cls):
    """The names in a class themselves. Python only shows them behind something that is read-only."""
    return gc.get_referents(vars(cls))[0]


class NamesOf:
    def __init__(self, cls):
        self.cls = cls

    def __reduce__(self):
        return names_of, (self.cls,)


def a_cell(cell):
    try:
        value = cell.cell_contents
    except ValueError:
        return make_cell, (), (), None, None, fill_cell
    if type(value) is dict and "__module__" in value and "__qualname__" not in value:
        # What looks up types in the class around it holds the names of that class.
        cls = next((one for one in gc.get_referrers(value) if isinstance(one, type) and names_of(one) is value), None)
        if cls is not None:
            value = NamesOf(cls)
    return make_cell, (), (value,), None, None, fill_cell


def make_class(tag, meta, name, bases, first):
    if tag in classes:
        return classes[tag]
    # A base class has heard of this class where it was made, and has what it did then with it.
    hooks = [(base, vars(base)["__init_subclass__"]) for base in {one for base in bases for one in base.__mro__} if "__init_subclass__" in vars(base) and is_by_value(base)]
    for base, _ in hooks:
        type.__setattr__(base, "__init_subclass__", classmethod(lambda cls, **more: None))
    try:
        make = abc.ABCMeta.__new__ if issubclass(meta, abc.ABCMeta) else type.__new__
        made = classes[tag] = make(meta, name, bases, dict(first))
    finally:
        for base, hook in hooks:
            type.__setattr__(base, "__init_subclass__", hook)
    return made


def make_enum(tag, meta, name, bases, first, members, more):
    if tag in classes:
        return classes[tag]
    space = meta.__prepare__(name, bases)
    for key, value in first.items():
        space[key] = value
    for key, value, _ in members:
        space[key] = value
    made = classes[tag] = enum.EnumMeta.__new__(meta, name, bases, space, **more)
    for key, _, attributes in members:
        vars(made.__members__[key]).update(attributes)
    return made


def finish_class(cls, state):
    own, registered = state
    for name, value in own.items():
        type.__setattr__(cls, name, value)
    for one in registered:
        abc.ABCMeta.register(cls, one)


def a_class(cls):
    tag = next((tag for tag, one in list(classes.items()) if one is cls), None)
    if tag is None:
        tag = os.urandom(8).hex()
        classes[tag] = cls
    own = {name: value for name, value in vars(cls).items() if name not in ("__dict__", "__weakref__", "__module__", "_abc_impl")}
    first = {"__module__": cls.__module__, "__qualname__": cls.__qualname__}
    finds_types = own.get("__annotate_func__")
    if finds_types is not None and getattr(finds_types, "__module__", None) != cls.__module__:
        # Of a module that makes classes, such as typing. It holds more of that than can go.
        del own["__annotate_func__"]
        own["__annotations__"] = cls.__annotations__
    if isinstance(cls, enum.EnumMeta):
        members = [
            (name, one._value_, {key: value for key, value in vars(one).items() if key not in ("_value_", "_name_", "__objclass__", "_sort_order_")})
            for name, one in cls.__members__.items()
        ]
        for name, value in list(own.items()):
            is_enums = name in ("__new__", "__reduce_ex__") or (name[:1] == "_" and name[-1:] == "_" and name[:2] != "__" and not is_by_value(getattr(value, "__func__", value)))
            if name in cls.__members__ or is_enums or name == "__new_member__":
                del own[name]
        more = {"boundary": cls._boundary_} if issubclass(cls, enum.Flag) and hasattr(cls, "_boundary_") else {}
        return make_enum, (tag, type(cls), cls.__name__, cls.__bases__, first, members, more), (own, []), None, None, finish_class
    if "__slots__" in own:
        slots = own.pop("__slots__")
        first["__slots__"] = slots if isinstance(slots, (str, tuple, list, dict)) else tuple(slots)
        for name in (slots,) if isinstance(slots, str) else tuple(slots):
            own.pop("_" + cls.__name__.lstrip("_") + name if name[:2] == "__" and name[-2:] != "__" else name, None)
    if "__orig_bases__" in own:
        first["__orig_bases__"] = own["__orig_bases__"]
    registered = []
    if isinstance(cls, abc.ABCMeta):
        from _abc import _get_dump
        registered = [one for one in (ref() for ref in _get_dump(cls)[0]) if one is not None]
    return make_class, (tag, type(cls), cls.__name__, cls.__bases__, first), (own, registered), None, None, finish_class


def load_module(name, inner):
    module = importlib.import_module(name)
    for one in inner:
        if one not in sys.modules:
            try:
                importlib.import_module(one)
            except Exception:
                pass
    return module


def a_module(module):
    loaded = list(sys.modules.items())
    names = [module.__name__] if sys.modules.get(module.__name__) is module else [name for name, one in loaded if one is module]
    if not names:
        raise pickle.PicklingError("a module that was made by a script")
    # An import of urllib.request leaves only urllib as a variable.
    return load_module, (names[0], [name for name, one in loaded if one is not None and name.startswith(names[0] + ".")])


def make_cache(function, how):
    return functools.lru_cache(**how)(function)


def a_cache(function):
    if not is_by_value(function):
        return NotImplemented
    return make_cache, (function.__wrapped__, function.cache_parameters()), {name: value for name, value in vars(function).items() if name != "__wrapped__"}


def make_proxy(of):
    return types.MappingProxyType(of)


def make_view(of, kind):
    return getattr(of, kind)()


def make_closed_file(mode, name):
    # A with statement leaves its file behind.
    file = open(os.devnull, re.sub("[ax]", "w", mode))
    getattr(getattr(file, "buffer", file), "raw", file).name = name
    file.close()
    return file


def a_file(file):
    if not file.closed:
        raise pickle.PicklingError("an open file")
    return make_closed_file, (getattr(file, "mode", "r"), getattr(file, "name", ""))


def make_lock(is_for_one_thread):
    return threading.RLock() if is_for_one_thread else threading.Lock()


def make_type_variable(kind, name, constraints, more):
    return kind(name, *constraints, **more)


def a_type_variable(one):
    kind = type(one)
    if getattr(sys.modules.get(one.__module__), one.__name__, None) is one:
        return NotImplemented
    if kind.__name__ == "TypeAliasType":
        return make_type_variable, (kind, one.__name__, (one.__value__,), {"type_params": one.__type_params__})
    if kind.__name__ != "TypeVar":
        return make_type_variable, (kind, one.__name__, (), {})
    more = {"bound": one.__bound__}
    if getattr(one, "__infer_variance__", False):
        more["infer_variance"] = True
    else:
        more.update(covariant=one.__covariant__, contravariant=one.__contravariant__)
    return make_type_variable, (kind, one.__name__, one.__constraints__, more)


@functools.lru_cache()
def cached():
    pass


LOCKS = (type(threading.Lock()), type(threading.RLock()))
WAYS = {
    getattr(types, "CellType", None): a_cell,
    types.ModuleType: a_module,
    types.CodeType: lambda code: (marshal.loads, (marshal.dumps(code),)),
    types.MappingProxyType: lambda proxy: (make_proxy, (dict(proxy),)),
    type(cached): a_cache,
    property: lambda one: (property, (one.fget, one.fset, one.fdel, one.__doc__)),
    staticmethod: lambda one: (staticmethod, (one.__func__,)),
    classmethod: lambda one: (classmethod, (one.__func__,)),
    type({}.keys()): lambda view: (make_view, (gc.get_referents(view)[0], "keys")),
    type({}.values()): lambda view: (make_view, (gc.get_referents(view)[0], "values")),
    type({}.items()): lambda view: (make_view, (gc.get_referents(view)[0], "items")),
    io.TextIOWrapper: a_file,
    io.BufferedReader: a_file,
    io.BufferedWriter: a_file,
    io.BufferedRandom: a_file,
    io.FileIO: a_file,
}
if hasattr(functools, "cached_property"):
    WAYS[functools.cached_property] = lambda one: (functools.cached_property, (one.func,), {"attrname": one.attrname})
# There is one of each in a program, and whoever has it compares with is.
ONE_OF_ITS_KIND = frozenset(("_Environ", "_MISSING_TYPE", "_HAS_DEFAULT_FACTORY_CLASS", "_FIELD_BASE", "_KW_ONLY_TYPE"))


class Carrier(pickle.Pickler):
    def __init__(self, file, locks):
        super().__init__(file, pickle.HIGHEST_PROTOCOL)
        self.locks = locks

    def reducer_override(self, thing):
        name = known_ids.get(id(thing))
        if name is not None:
            return here, (name,)
        kind = type(thing)
        if kind is types.FunctionType:
            return a_function(thing) if is_by_value(thing) else NotImplemented
        if isinstance(thing, type):
            return a_class(thing) if is_by_value(thing) else NotImplemented
        way = WAYS.get(kind)
        if way is not None:
            return way(thing)
        if id(thing) in self.locks:
            return make_lock, (kind is not LOCKS[0],)
        if kind.__name__ in ONE_OF_ITS_KIND and kind.__module__ in ("os", "dataclasses"):
            module = sys.modules[kind.__module__]
            for name, one in vars(module).items():
                if one is thing:
                    return getattr, (module, name)
        if kind.__module__ == "typing" and kind.__name__ in ("TypeVar", "ParamSpec", "TypeVarTuple", "TypeAliasType"):
            return a_type_variable(thing)
        return NotImplemented


class Nowhere:
    def write(self, data):
        return len(data)


def goes(value, locks):
    try:
        Carrier(Nowhere(), locks).dump(value)
        return True
    except Exception:
        return False


# What a script sets besides its variables

def set_filters(module, filters):
    module.resetwarnings()
    module.filters[:] = filters


SETTINGS = {
    "random": (lambda module: module.getstate(), lambda module, state: module.setstate(state)),
    "decimal": (lambda module: module.getcontext(), lambda module, state: module.setcontext(state)),
    "locale": (lambda module: module.setlocale(module.LC_ALL), lambda module, state: module.setlocale(module.LC_ALL, state)),
    "warnings": (lambda module: module.filters[:], set_filters),
    "numpy": (lambda module: module.get_printoptions(), lambda module, state: module.set_printoptions(**state)),
    "numpy.random": (lambda module: module.get_state(), lambda module, state: module.set_state(state)),
}


def surroundings():
    began_with, path = start
    settings = dict(later)
    for name, (read, _) in SETTINGS.items():
        if name in sys.modules:
            try:
                settings[name] = pickle.dumps(read(sys.modules[name]))
            except Exception:
                settings.pop(name, None)
    try:
        folder = os.getcwd()
    except OSError:
        folder = None
    return {
        "folder": folder,
        "set": {name: value for name, value in os.environ.items() if began_with.get(name) != value},
        "unset": [name for name in began_with if name not in os.environ],
        "path": sys.path[:] if sys.path != path else None,
        "settings": settings,
    }


def move_to(place):
    began_with, path = start
    wanted = {**{name: value for name, value in began_with.items() if name not in place["unset"]}, **place["set"]}
    for name in [name for name in os.environ if name not in wanted]:
        del os.environ[name]
    for name, value in wanted.items():
        if os.environ.get(name) != value:
            os.environ[name] = value
    sys.path[:] = place["path"] or path
    try:
        if place["folder"] is not None:
            os.chdir(place["folder"])
    except OSError:
        pass
    later.clear()
    later.update(place["settings"])


# What GoodVibes asks for

def theirs():
    return {name: value for name, value in user_ns.items() if name not in NOT_THEIRS and name not in old and known.get(name) is not value}


def look(code, bound):
    """What the script needs that isn't here, and which of the variables it names are."""
    have, words = theirs(), names_in(code).union(bound)
    missing = reach(read_by(code, bound), have)[1]
    return {
        "missing": [name for name in missing if not hasattr(builtins, name)],
        "has": {name: named.get(name, 0) for name in have if name in words or words & SEES_ALL},
    }


def write(path, place, values, locks):
    with open(path, "wb", opener=lambda name, flags: os.open(name, flags, 0o600)) as file:
        pickle.dump(VERSION, file)
        pickle.dump(({name: named.get(name, 0) for name in values}, place), file)
        carrier = Carrier(file, locks)
        for value in values.values():
            carrier.dump(value)


def give(code, bound, also, has, without, may_stay, may_go, keeps, moves, path):
    """
    Writes the variables for the script into a file, all of them as soon as it names one. "stays" says that it has to run here:
    it uses these, or variables that a thread is still working on when there are none. With keeps, the variables here still
    count: nothing comes back from the other program.
    """
    newer = {name for name, number in has.items() if number > named.get(name, 0)}
    have, words = {name: value for name, value in theirs().items() if name not in newer}, names_in(code).union(bound, also)
    if not keeps:
        old.update(newer)
    read = read_by(code, bound).union(also)
    is_wanted = any(words & SEES_ALL or (name in words and (name in read or not isinstance(value, types.ModuleType))) for name, value in have.items())
    if not is_wanted and not moves:
        return {}
    used, names, locks = reach(read, have)[0], [], {}
    if not may_go:
        # Not even a file: whoever reads it would run what is in it.
        needed = [name for name in have if name in used]
        return {"stays": needed} if may_stay and needed else {"needed": needed}
    if is_wanted:
        if may_stay and used and is_busy(have):
            return {"stays": []}
        have = {name: Known(known_ids[id(value)]) if id(value) in known_ids else value for name, value in have.items()}
        for value in have.values():
            if type(value) in LOCKS and value.acquire(False):
                value.release()
                locks[id(value)] = value
        names = [name for name, value in have.items() if name not in without and (name not in stayed or goes(value, locks))]
    place = surroundings() if moves else None
    try:
        write(path, place, {name: have[name] for name in names}, locks)
    except Exception:
        can_go = [name for name in names if goes(have[name], locks)]
        # Each of them goes by itself, so there is no room for all.
        names = can_go if len(can_go) < len(names) else []
        try:
            write(path, place, {name: have[name] for name in names}, locks)
        except Exception:
            names = []
    if not is_wanted:
        return {"file": True}
    stays = [name for name in have if name not in names]
    needed = [name for name in stays if name in used]
    if may_stay and needed:
        os.unlink(path)
        return {"stays": needed}
    stayed.clear()
    stayed.update(stays)
    if not keeps:
        old.update(names)
    return {"file": True, "names": names, "needed": needed, "left": keeps or len(stays) > 0}


def take(path, names, needed):
    """Takes over what is in the file. "failed" are variables that can't be made here."""
    got = {}
    try:
        with open(path, "rb") as file:
            os.unlink(path)
            numbers, place = pickle.load(file) if pickle.load(file) == VERSION else (None, None)
            if place is not None:
                move_to(place)
            if names and numbers is None:
                return {"failed": names}
            reader = pickle.Unpickler(file)
            for name in names or ():
                try:
                    got[name] = reader.load()
                except BaseException:
                    return {"failed": [name]}
    except (OSError, EOFError):
        if names:
            return {"failed": names}
    if names is None:
        return {}
    for name in [*old.difference(got), *needed]:
        user_ns.pop(name, None)
    for name, value in got.items():
        if name in user_ns and name not in old and named.get(name, 0) > numbers[name]:
            continue
        user_ns[name] = value
        named[name] = numbers[name]
    old.clear()
    return {}


def back(names):
    """The other program has not taken them, or it is gone with them. What there is here counts again."""
    old.difference_update(old.copy() if names is None else names)
    return {}


def begin(code, bound, number):
    """Before a script runs here. What it names was taken over from here and not given back, so it is gone."""
    words = names_in(code).union(bound)
    gone = old.copy() if words & SEES_ALL else old & words
    for name in gone:
        user_ns.pop(name, None)
    old.difference_update(gone)
    for name in words:
        named[name] = number
    for name, state in list(later.items()):
        try:
            if name.partition(".")[0] in words:
                importlib.import_module(name)
            if name in sys.modules:
                del later[name]
                SETTINGS[name][1](sys.modules[name], pickle.loads(state))
        except Exception:
            pass
`.trim();
