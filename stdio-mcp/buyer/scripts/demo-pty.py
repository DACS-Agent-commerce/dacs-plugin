"""Run a local demo controller with a private controlling terminal."""
import fcntl
import os
import pty
import sys
import termios

os.setsid()
master, slave = pty.openpty()
try:
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    # Keep the slave open between the Start and Pay leases.
    os.set_inheritable(slave, True)
    os.set_inheritable(master, True)
    os.environ["DEMO_MASTER"] = str(master)
    os.execv(sys.argv[1], sys.argv[1:])
finally:
    os.close(slave)
    os.close(master)
