#!/usr/bin/env python3
"""
Cloud MCPFS Linux FUSE3 Mount Client

Mounts any Cloud MCPFS workspace branch as a real Linux POSIX directory (`/mnt/mcpfs`),
backing every syscall (getattr, readdir, open, read, write, create, unlink, mkdir, rmdir,
rename, truncate, chmod, chown, symlink, readlink, link, statfs) with MCP tool calls on the
Cloud MCPFS `/mcp` endpoint
plus a short-TTL metadata cache so `ls`, `git`, `rg`, and coding agents feel snappy.

Usage:
    python mcpfs_fuse.py https://mcpfs-edge.<acct>.workers.dev /mnt/mcpfs \
        --workspace demo --branch main --api-key "$MCPFS_API_KEY"
"""

from __future__ import annotations

import argparse
import base64
import errno
import os
import stat as stat_mod
import time
import urllib.error
import json
import urllib.parse
import urllib.request
from typing import Any, Dict, Optional

try:
    from fuse import FUSE, FuseOSError, Operations  # type: ignore
except ImportError:
    # Without fusepy the class still works as a plain client (tests, scripts); errors keep errno.
    class FuseOSError(OSError):  # type: ignore
        def __init__(self, code: int) -> None:
            super().__init__(code, os.strerror(code))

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
    "EBADF": errno.EBADF,
    "EXDEV": errno.EXDEV,
    "ENOSPC": errno.ENOSPC,
    "EROFS": errno.EROFS,
}

# Key in a tools/call result's _meta that says which structuredContent key holds a wrapped list or value.
WRAPPED_META = "cloud-mcpfs/wrapped"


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
        self._rpc_id = 0

    def _headers(self) -> Dict[str, str]:
        h = {"x-mcpfs-agent": self.agent, "content-type": "application/json"}
        if self.api_key:
            h["authorization"] = f"Bearer {self.api_key}"
        return h

    def _url(self) -> str:
        q = urllib.parse.urlencode({"workspace": self.workspace})
        return f"{self.base_url}/mcp?{q}"

    def _invalidate(self, path: str) -> None:
        self._stat_cache.pop(path, None)
        parent = os.path.dirname(path.rstrip("/")) or "/"
        self._stat_cache.pop(parent, None)

    def _call(self, tool: str, args: Dict[str, Any]) -> Any:
        """Call one MCP tool on POST /mcp and return its result, or raise FuseOSError."""
        self._rpc_id += 1
        payload = {
            "jsonrpc": "2.0",
            "id": self._rpc_id,
            "method": "tools/call",
            "params": {"name": tool, "arguments": {**args, "branch": self.branch}},
        }
        req = urllib.request.Request(
            self._url(), data=json.dumps(payload).encode("utf-8"), headers=self._headers(), method="POST"
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                msg = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                raise FuseOSError(errno.EACCES) from None
            raise FuseOSError(errno.EIO) from None
        except (urllib.error.URLError, json.JSONDecodeError, TimeoutError):
            raise FuseOSError(errno.EIO) from None
        return unwrap_rpc(msg)

    # ---------- POSIX FUSE Syscalls ----------

    def getattr(self, path: str, fh: Any = None) -> Dict[str, Any]:
        now = time.monotonic()
        cached = self._stat_cache.get(path)
        if cached and cached[0] > now:
            return cached[1]
        st = self._call("fs_stat", {"path": path, "followSymlinks": False})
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
        entries = self._call("fs_ls", {"path": path}) or []
        return [".", ".."] + [entry["name"] for entry in entries]

    def readlink(self, path: str) -> str:
        return self._call("fs_readlink", {"path": path})["target"]

    def open(self, path: str, flags: int) -> int:
        self._fh += 1
        return self._fh

    def create(self, path: str, mode: int, fi: Any = None) -> int:
        self._call("fs_write", {"path": path, "content": "", "mode": mode & 0o7777, "createParents": False})
        self._invalidate(path)
        self._fh += 1
        return self._fh

    def read(self, path: str, size: int, offset: int, fh: int) -> bytes:
        res = self._call("fs_read", {"path": path, "offset": offset, "length": size, "encoding": "base64"})
        return base64.b64decode(res.get("data", ""))

    def write(self, path: str, data: bytes, offset: int, fh: int) -> int:
        self._call(
            "fs_write",
            {
                "path": path,
                "content": base64.b64encode(data).decode("ascii"),
                "encoding": "base64",
                "offset": offset,
                "createParents": False,
            },
        )
        self._invalidate(path)
        return len(data)

    def truncate(self, path: str, length: int, fh: Any = None) -> None:
        self._call("fs_truncate", {"path": path, "length": length})
        self._invalidate(path)

    def unlink(self, path: str) -> None:
        self._call("fs_rm", {"path": path})
        self._invalidate(path)

    def mkdir(self, path: str, mode: int) -> None:
        self._call("fs_mkdir", {"path": path, "mode": mode & 0o7777, "recursive": False})
        self._invalidate(path)

    def rmdir(self, path: str) -> None:
        self._call("fs_rmdir", {"path": path})
        self._invalidate(path)

    def rename(self, old: str, new: str) -> None:
        self._call("fs_mv", {"from": old, "to": new})
        self._invalidate(old)
        self._invalidate(new)

    def symlink(self, target: str, source: str) -> None:
        self._call("fs_ln", {"target": source, "path": target, "symbolic": True})
        self._invalidate(target)

    def link(self, target: str, source: str) -> None:
        self._call("fs_ln", {"target": source, "path": target, "symbolic": False})
        self._invalidate(target)

    def chmod(self, path: str, mode: int) -> None:
        self._call("fs_chmod", {"path": path, "mode": mode & 0o7777})
        self._invalidate(path)

    def chown(self, path: str, uid: int, gid: int) -> None:
        st = self.getattr(path)
        self._call(
            "fs_chown",
            {"path": path, "uid": st["st_uid"] if uid < 0 else uid, "gid": st["st_gid"] if gid < 0 else gid},
        )
        self._invalidate(path)

    def statfs(self, path: str) -> Dict[str, int]:
        # fs_statfs needs an admin key; a normal key still mounts, with generic numbers.
        try:
            st = self._call("fs_statfs", {})
        except OSError:
            st = {}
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


def unwrap_rpc(msg: Dict[str, Any]) -> Any:
    """Turn a JSON-RPC tools/call reply into the tool's return value, or raise FuseOSError."""
    if "error" in msg:
        data = msg["error"].get("data") or {}
        raise FuseOSError(POSIX_NAME_TO_ERRNO.get(data.get("code", ""), errno.EIO))
    result = msg.get("result") or {}
    sc = result.get("structuredContent")
    if result.get("isError"):
        code = sc.get("code", "") if isinstance(sc, dict) else ""
        if isinstance(sc, dict) and "issues" in sc:
            raise FuseOSError(errno.EINVAL)
        raise FuseOSError(POSIX_NAME_TO_ERRNO.get(code, errno.EIO))
    key = (result.get("_meta") or {}).get(WRAPPED_META)
    if key in ("items", "value") and isinstance(sc, dict) and key in sc:
        return sc[key]
    if sc is not None:
        return sc
    content = result.get("content") or [{}]
    return content[0].get("text")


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
