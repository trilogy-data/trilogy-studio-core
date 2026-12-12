"""The container entrypoint: who the server runs as."""

import os

import pytest

import drop_privileges


def test_a_non_root_start_runs_the_command_unchanged(monkeypatch):
    ran: list[tuple[str, list[str]]] = []
    monkeypatch.setattr(os, "getuid", lambda: 1000, raising=False)
    monkeypatch.setattr(
        drop_privileges, "drop_to", lambda *a: pytest.fail("not root: nothing to drop")
    )
    monkeypatch.setattr(os, "execvp", lambda file, args: ran.append((file, args)))
    drop_privileges.main(["drop_privileges.py", "gunicorn", "main:app"])
    assert ran == [("gunicorn", ["gunicorn", "main:app"])]


def test_root_drops_to_the_app_user_before_the_command(monkeypatch):
    order: list[str] = []
    monkeypatch.setattr(os, "getuid", lambda: 0, raising=False)
    monkeypatch.setattr(drop_privileges, "drop_to", lambda user: order.append(user))
    monkeypatch.setattr(os, "execvp", lambda file, args: order.append(file))
    drop_privileges.main(["drop_privileges.py", "gunicorn"])
    assert order == ["appuser", "gunicorn"]


def test_no_command_is_a_usage_error():
    with pytest.raises(SystemExit, match="usage"):
        drop_privileges.main(["drop_privileges.py"])
