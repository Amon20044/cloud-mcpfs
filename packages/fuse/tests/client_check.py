#!/usr/bin/env python3
"""Drives McpfsFuse's syscall methods against a running server, without mounting.

Usage: python3 client_check.py http://127.0.0.1:8787
Needs no fusepy: without it, McpfsFuse still works as a plain client.
"""
import errno
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import mcpfs_fuse as m  # noqa: E402


def expect_errno(fn, code):
    try:
        fn()
    except OSError as e:
        assert e.errno == code, f"expected {errno.errorcode[code]}, got {e.errno}"
        return
    raise AssertionError(f"expected {errno.errorcode[code]}")


def main() -> None:
    fs = m.McpfsFuse(sys.argv[1], api_key=os.environ.get("MCPFS_API_KEY"))
    fs.mkdir("/f", 0o755)
    fs.create("/f/x", 0o644)
    fs.write("/f/x", b"\x00\xffabc", 0, 1)
    fs.write("/f/x", b"ZZ", 2, 1)
    assert fs.read("/f/x", 100, 0, 1) == b"\x00\xffZZc"
    assert fs.read("/f/x", 2, 3, 1) == b"Zc"
    big = os.urandom(70_000)
    fs.create("/f/big", 0o644)
    fs.write("/f/big", big, 0, 1)
    assert fs.read("/f/big", 70_000, 0, 1) == big
    fs.truncate("/f/x", 2)
    assert fs.getattr("/f/x")["st_size"] == 2
    fs.symlink("/f/l", "/f/x")
    assert fs.readlink("/f/l") == "/f/x"
    fs.link("/f/h", "/f/x")
    fs.chmod("/f/x", 0o600)
    assert fs.getattr("/f/x")["st_mode"] & 0o777 == 0o600
    fs.chown("/f/x", 1000, -1)
    assert fs.getattr("/f/x")["st_uid"] == 1000
    fs.rename("/f/x", "/f/y")
    assert sorted(fs.readdir("/f", 0)) == [".", "..", "big", "h", "l", "y"]
    expect_errno(lambda: fs.rmdir("/f"), errno.ENOTEMPTY)
    expect_errno(lambda: fs.getattr("/nope"), errno.ENOENT)
    for p in ["/f/y", "/f/l", "/f/h", "/f/big"]:
        fs.unlink(p)
    fs.rmdir("/f")
    assert fs.statfs("/")["f_bsize"] == 4096
    print("ok")


if __name__ == "__main__":
    main()
