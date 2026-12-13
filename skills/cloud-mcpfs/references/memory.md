# Cloud-MCPFS Memory Reference

Cloud-MCPFS implements **AgentMemory** directly on the Linux filesystem ("Everything is a File"). All memory paths are configurable via `McpfsConfig.memory` (zero hardcoded paths).

## 4 Configurable Memory Tiers

| Tier | Default Directory | Purpose |
| --- | --- | --- |
| `working` | `/memory/working` | Active task plan, partial progress, scratchpad state |
| `episodic` | `/memory/episodic/YYYY-MM-DD` | Timestamped tool outcomes, observations, session logs |
| `semantic` | `/memory/semantic` | Verified facts, architecture decisions, domain knowledge |
| `procedural` | `/memory/procedural` | Reusable runbooks, debugging playbooks, verified workflows |

## Recommended Agent Memory Loop

1. **Start of run:** Call `memory_recall` for the current task topic and inspect `memory_list` (`tier: "working"`) to resume unfinished work.
2. **Isolate risky sessions:** Fork a session branch via `AgentMemory.startSession(sessionId)` (O(1) CoW fork) so unverified reasoning never pollutes `main`.
3. **Record observations:** Write structured Markdown records with `memory_remember` (`tags`, `source`, `confidence`).
4. **Update beliefs cleanly:** When new evidence contradicts an older semantic memory, use `memory_supersede` instead of silently overwriting. Cloud-MCPFS links both files via `memory.superseded_by` and `memory.supersedes` xattrs.
5. **Checkpoint & consolidate:** Call `memory_checkpoint` before large consolidations or `AgentMemory.consolidateSession()` (auto-snapshots `main`, then runs a 3-way conflict-checked merge).
6. **Recover from mistakes:** Call `memory_rollback` to rewind to any named checkpoint in O(delta) time, or `fs_restore_trash` to recover a forgotten memory.
