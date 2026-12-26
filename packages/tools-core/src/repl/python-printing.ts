/**
 * Python code that defines `_gv_printing()`. It gives the class of streams for a file descriptor whose text is with the reader
 * as soon as it is printed: a script can be stopped at any moment, also in the middle of something during which Python does
 * nothing else and passes nothing on.
 */
export const PYTHON_PRINTING = `
def _gv_printing():
    import builtins
    import functools
    import io
    import sys

    class Direct(io.FileIO):
        def write(self, data):
            done = super().write(data)
            if type(data) is bytes and done == len(data):
                return done
            # Not all of it was taken, or none at all because a program has told the pipe not to wait.
            whole = memoryview(data).cast("B")
            done = done or 0
            while done < len(whole):
                import select
                select.select([], [self], [])
                done += super().write(whole[done:]) or 0
            return done

    class Printed(io.TextIOWrapper):
        def __init__(self, fd):
            super().__init__(Direct(fd, "w", closefd=False), encoding="utf-8", errors="backslashreplace", write_through=True)

    in_pieces = builtins.print

    @functools.wraps(in_pieces)
    def in_one(*values, file=None, flush=False, **how):
        stream = sys.stdout if file is None else file
        if type(stream) is not Printed:
            return in_pieces(*values, file=file, flush=flush, **how)
        # Piece by piece, the lines of several threads and programs would get mixed up.
        text = io.StringIO()
        try:
            in_pieces(*values, file=text, **how)
        finally:
            stream.write(text.getvalue())

    builtins.print = in_one
    return Printed
`;
