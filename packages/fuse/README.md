# `@mcpfs/fuse` — Linux FUSE3 Mount Bridge

Mount any Cloud MCPFS workspace branch directly onto a Linux directory (`/mnt/workspace`) so standard CLI tools (`ls`, `cat`, `rg`, `git`, `python`, `cargo`) and coding agents operate on Cloudflare R2 + SQLite Durable Objects as if it were a local POSIX disk.

## Requirements (Linux)
```bash
sudo apt-get install -y fuse3 libfuse3-dev
pip install fusepy
```

## Usage
```bash
mkdir -p /mnt/mcpfs
python mcpfs_fuse.py https://mcpfs-edge.<your-subdomain>.workers.dev /mnt/mcpfs \
  --workspace my-agent \
  --branch main \
  --api-key "$MCPFS_API_KEY"
```

Every POSIX syscall (`getattr`, `readdir`, `open`, `read`, `write`, `create`, `unlink`, `mkdir`, `rmdir`, `rename`, `truncate`, `chmod`, `symlink`, `readlink`, `link`, `statfs`) maps directly onto the Cloud MCPFS Worker API with a short-TTL metadata cache for responsive directory traversal.
