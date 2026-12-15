**Fixed:** `diff`, `merge` and `statfs` no longer miss files nested more than 64 folders deep. Before, `merge` silently left such files behind and `diff` did not list them.
**Changed:** `find` with no `maxDepth` now searches the whole tree instead of stopping 64 folders down. Walks are iterative, so a very deep tree cannot overflow the stack.
