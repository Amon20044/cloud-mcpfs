#!/usr/bin/env python3
"""
Cloud MCPFS Linux FUSE3 Mount Client

Mounts any Cloud MCPFS workspace branch as a real Linux POSIX directory (`/mnt/mcpfs`),
backing every syscall (getattr, readdir, open, read, write, create, unlink, mkdir, rmdir,
rename, truncate, chmod, symlink, readlink, link, statfs) with the Cloud MCPFS Worker API
plus a short-TTL metadata cache so `ls`, `git`, `rg`, and coding agents feel snappy.

Usage:
    python mcpfs_fuse.py https://mcpfs-edge.<acct>.workers.dev /mnt/mcpfs \
        --workspace demo --branch main --api-key "$MCPFS_API_KEY"
"""

from __future__ import annotations

import argparse
import errno
import os
import stat as stat_mod
import time
import urllib.error
import urllib.parse
import urllib.request
import json
from typing import Any, Dict, Optional

try:
    from fuse import FUSE, FuseOSError, Operations  # type: ignore
except ImportError:
    FuseOSError = OSError  # type: ignore

    class Operations:  # type: ignore
        pass

    FUSE = None  # type: ignore


POSIX_NAME_TO_ERRNO: Dict[str, int] = {
    "ENOENT": errno.ENOENT,
    "EIO": errno.EIO,
    "EMLINK": errno.EMLINK,
    "EEXIST": errno.EEXIST,
    "ENOTDIR": errno.ENOTDIR,
    "EISDIR": errno.EISDIR,
    "ENOTEMPTY": errno.ENOTEMPTY,
    "EACCES": errno.EACCES,
    "EINVAL": errno.EINVAL,
    "ELOOP": errno.ELOOP,
    "EAGAIN": errno.EAGAIN,
    "ENAMETOOLONG": errno.ENAMETOOLONG,
}


class McpfsFuse(Operations):
    def __init__(
        self,
        base_url: str,
        workspace: str = "default",
        branch: str = "main",
        api_key: Optional[str] = None,
        agent: str = "mcpfs-fuse",
        cache_ttl_s: float = 0.5,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.workspace = workspace
        self.branch = branch
        self.api_key = api_key
        self.agent = agent
        self.cache_ttl_s = cache_ttl_s
        self._stat_cache: Dict[str, tuple[float, Dict[str, Any]]] = {}
        self._fh = 10

    def _headers(self, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
        h = {"x-mcpfs-agent": self.agent}
        if self.api_key:
            h["authorization"] = f"Bearer {self.api_key}"
        if extra:
            h.update(extra)
        return h

    def _url(self, sub: str, params: Optional[Dict[str, Any]] = None) -> str:
        base = f"{self.base_url}/v1/ws/{urllib.parse.quote(self.workspace, safe='')}{sub}"
        if not params:
            return base
        q = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
        return f"{base}?{q}" if q else base

    def _invalidate(self, path: str) -> None:
        self._stat_cache.pop(path, None)
        parent = os.path.dirname(path.rstrip("/")) or "/"
        self._stat_cache.pop(parent, None)

    def _req(
        self,
        method: str,
        sub: str,
        params: Optional[Dict[str, Any]] = None,
        body: Optional[bytes] = None,
        content_type: Optional[str] = None,
    ) -> bytes:
        headers = self._headers({"content-type": content_type} if content_type else None)
        req = urllib.request.Request(self._url(sub, params), data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                err_obj = json.loads(raw)
                code = err_obj.get("code", "")
                if code in POSIX_NAME_TO_ERRNO:
                    raise FuseOSError(POSIX_NAME_TO_ERRNO[code]) from None
            except json.JSONDecodeError:
                pass
            if e.code == 404:
                raise FuseOSError(errno.ENOENT) from None
            if e.code == 403:
                raise FuseOSError(errno.EACCES) from None
            raise FuseOSError(errno.EIO) from None

    def _json(self, method: str, sub: str, params: Optional[Dict[str, Any]] = None, payload: Any = None) -> Any:
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        raw = self._req(method, sub, params=params, body=body, content_type="application/json" if body else None)
        return json.loads(raw.decode("utf-8")) if raw else {}

    # ---------- POSIX FUSE Syscalls ----------

    def getattr(self, path: str, fh: Any = None) -> Dict[str, Any]:
        now = time.monotonic()
        cached = self._stat_cache.get(path)
        if cached and cached[0] > now:
            return cached[1]
        st = self._json("GET", "/fs/stat", {"path": path, "branch": self.branch, "follow": "false"})
        attrs = {
            "st_ino": st["ino"],
            "st_mode": st["mode"],
            "st_nlink": st["nlink"],
            "st_uid": st.get("uid", os.getuid()),
            "st_gid": st.get("gid", os.getgid()),
            "st_size": st["size"],
            "st_atime": st["atimeMs"] / 1000.0,
            "st_mtime": st["mtimeMs"] / 1000.0,
            "st_ctime": st["ctimeMs"] / 1000.0,
        }
        self._stat_cache[path] = (now + self.cache_ttl_s, attrs)
        return attrs

    def readdir(self, path: str, fh: Any) -> list[str]:
        res = self._json("GET", "/fs/ls", {"path": path, "branch": self.branch})
        return [".", ".."] + [entry["name"] for entry in res.get("entries", [])]

    def readlink(self, path: str) -> str:
        return self._json("GET", "/fs/readlink", {"path": path, "branch": self.branch})["target"]

    def open(self, path: str, flags: int) -> int:
        self._fh += 1
        return self._fh

    def create(self, path: str, mode: int, fi: Any = None) -> int:
        self._req(
            "PUT",
            "/fs/file",
            params={"path": path, "branch": self.branch, "mode": mode & 0o7777, "createParents": "false"},
            body=b"",
            content_type="application/octet-stream",
        )
        self._invalidate(path)
        self._fh += 1
        return self._fh

    def read(self, path: str, size: int, offset: int, fh: int) -> bytes:
        return self._req(
            "GET",
            "/fs/file",
            params={"path": path, "branch": self.branch, "offset": offset, "length": size},
        )

    def write(self, path: str, data: bytes, offset: int, fh: int) -> int:
        self._req(
            "PUT",
            "/fs/file",
            params={"path": path, "branch": self.branch, "offset": offset, "createParents": "false"},
            body=data,
            content_type="application/octet-stream",
        )
        self._invalidate(path)
        return len(data)

    def truncate(self, path: str, length: int, fh: Any = None) -> None:
        self._json("POST", "/fs/truncate", payload={"path": path, "length": length, "branch": self.branch})
        self._invalidate(path)

    def unlink(self, path: str) -> None:
        self._req("DELETE", "/fs/file", params={"path": path, "branch": self.branch})
        self._invalidate(path)

    def mkdir(self, path: str, mode: int) -> None:
        self._json(
            "POST",
            "/fs/mkdir",
            payload={"path": path, "mode": mode & 0o7777, "recursive": False, "branch": self.branch},
        )
        self._invalidate(path)

    def rmdir(self, path: str) -> None:
        self._json("POST", "/fs/rmdir", payload={"path": path, "branch": self.branch})
        self._invalidate(path)

    def rename(self, old: str, new: str) -> None:
        self._json("POST", "/fs/rename", payload={"from": old, "to": new, "branch": self.branch})
        self._invalidate(old)
        self._invalidate(new)

    def symlink(self, target: str, source: str) -> None:
        self._json("POST", "/fs/link", payload={"target": source, "path": target, "symbolic": True, "branch": self.branch})
        self._invalidate(target)

    def link(self, target: str, source: str) -> None:
        self._json("POST", "/fs/link", payload={"target": source, "path": target, "symbolic": False, "branch": self.branch})
        self._invalidate(target)

    def chmod(self, path: str, mode: int) -> None:
        self._json("POST", "/fs/chmod", payload={"path": path, "mode": mode & 0o7777, "branch": self.branch})
        self._invalidate(path)

    def statfs(self, path: str) -> Dict[str, int]:
        st = self._json("GET", "/statfs", {"branch": self.branch})
        bsize = 4096
        used_blocks = max(1, st.get("physicalCasBytes", 0) // bsize)
        total_blocks = max(used_blocks + 10_000_000, 10_000_000)
        return {
            "f_bsize": bsize,
            "f_frsize": bsize,
            "f_blocks": total_blocks,
            "f_bfree": total_blocks - used_blocks,
            "f_bavail": total_blocks - used_blocks,
            "f_files": 1_000_000,
            "f_ffree": max(0, 1_000_000 - st.get("files", 0)),
            "f_namemax": 255,
        }


def main() -> None:
    if FUSE is None:
        raise SystemExit("fusepy is not installed. Run: pip install fusepy (with libfuse3 on Linux)")
    parser = argparse.ArgumentParser(description="Mount a Cloud MCPFS workspace via Linux FUSE")
    parser.add_argument("url", help="Cloud MCPFS Worker base URL")
    parser.add_argument("mountpoint", help="Local Linux directory mountpoint")
    parser.add_argument("--workspace", default="default")
    parser.add_argument("--branch", default="main")
    parser.add_argument("--api-key", default=os.environ.get("MCPFS_API_KEY"))
    parser.add_argument("--foreground", action="store_true", default=True)
    args = parser.parse_args()

    fs = McpfsFuse(args.url, workspace=args.workspace, branch=args.branch, api_key=args.api_key)
    FUSE(fs, args.mountpoint, nothreads=False, foreground=args.foreground)


if __name__ == "__main__":
    main()
