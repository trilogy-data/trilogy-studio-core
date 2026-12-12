"""Container entrypoint: hand Fly's API socket to the app user, then run the
server as that user.

The access log authenticates to Google with an identity token Fly signs for
the Machine (``access_log.FlyFederation``), requested over ``/.fly/api``. Fly
mounts that socket root-only, so the container starts as root for this one
step and everything after it runs unprivileged. Off Fly there is no socket and
the only effect is the drop to the app user; started as any other user, the
command runs unchanged.

    python drop_privileges.py gunicorn main:app ...
"""

from __future__ import annotations

import os
import sys

APP_USER = "appuser"
FLY_API_SOCKET = "/.fly/api"


def drop_to(user: str, socket_path: str = FLY_API_SOCKET) -> None:
    import pwd

    account = pwd.getpwnam(user)
    if os.path.exists(socket_path):
        os.chown(socket_path, account.pw_uid, -1)
    os.initgroups(user, account.pw_gid)
    os.setgid(account.pw_gid)
    os.setuid(account.pw_uid)
    os.environ["HOME"] = account.pw_dir
    os.environ["USER"] = user


def main(argv: list[str]) -> None:
    if len(argv) < 2:
        raise SystemExit("usage: drop_privileges.py COMMAND [ARG...]")
    if hasattr(os, "getuid") and os.getuid() == 0:
        drop_to(APP_USER)
    os.execvp(argv[1], argv[1:])


if __name__ == "__main__":
    main(sys.argv)
