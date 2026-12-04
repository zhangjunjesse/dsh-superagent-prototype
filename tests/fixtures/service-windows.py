"""Run the unmodified POSIX service CLI with native Windows Python and Git Bash."""
import errno
import msvcrt
import os
import runpy
import shlex
import shutil
import subprocess
import sys
from types import SimpleNamespace


def flock(file, flags):
    mode = msvcrt.LK_NBLCK if flags & 2 else msvcrt.LK_LOCK
    try:
        msvcrt.locking(file.fileno(), mode, 1)
    except OSError as error:
        if error.errno != errno.EACCES:
            raise
        raise BlockingIOError from error


sys.modules['fcntl'] = SimpleNamespace(flock=flock, LOCK_EX=1, LOCK_NB=2)
bash = os.environ['SERVICE_BASH']
run = subprocess.run


def shell_program(command, **options):
    script = shutil.which(command[0])
    if script and script.lower().endswith('.sh'):
        # MSYS expands unquoted braces in native argv, including tmux's #{pane_pid}.
        return run([bash, '-c', shlex.join(['exec', '/usr/bin/bash', script, *command[1:]])], **options)
    return run(command, **options)


def interrupt(pid, sig):
    run([bash, '-c', 'kill "-$1" "$2"', 'kill', str(sig), str(pid)], check=True)


subprocess.run = shell_program
os.kill = interrupt
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name='__main__')
