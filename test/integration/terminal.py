"""Exercise the real remote CLI in a PTY; no human terminal is touched."""
import os
import fcntl
import struct
import termios
import re
import pty
import select
import signal
import sys
import time

pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
    os.environ['TERM'] = 'xterm-256color'
    os.execvp('codex', ['codex', 'resume', '--remote', sys.argv[1], '--no-alt-screen', sys.argv[2]])
try:
    output = b''
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        ready, _, _ = select.select([fd], [], [], .2)
        if not ready:
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        output += chunk
        if b'\x1b[6n' in chunk:
            os.write(fd, b'\x1b[1;1R')
        if b'local fixture reply' in output:
            print('CLI_SHARED_HISTORY_VISIBLE', flush=True)
            break
    else:
        print(re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]', b'', output)[-2500:].decode(errors='replace'), file=sys.stderr)
        raise RuntimeError('CLI did not display shared history')
    if len(sys.argv) > 3 and b'local fixture reply' in output:
        # Drain the initial redraw before entering a task, then keep consuming
        # TUI output so its PTY cannot block while the parent steers/interrupts.
        while select.select([fd], [], [], .3)[0]:
            os.read(fd, 65536)
        os.write(fd, sys.argv[3].encode())
        time.sleep(.1)
        os.write(fd, b'\r')
        while True:
            ready, _, _ = select.select([fd, sys.stdin], [], [], .2)
            if sys.stdin in ready:
                sys.stdin.readline()
                break
            if fd in ready:
                chunk = os.read(fd, 65536)
                if b'\x1b[6n' in chunk:
                    os.write(fd, b'\x1b[1;1R')
    if b'local fixture reply' not in output:
        # Fixture-only output, no user home or credentials in this test.
        print(output.decode(errors='replace')[-2000:], file=sys.stderr)
        raise RuntimeError('CLI exited before loading shared history')
finally:
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    os.close(fd)
    os.waitpid(pid, 0)
