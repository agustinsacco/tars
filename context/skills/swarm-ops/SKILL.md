---
name: swarm-ops
description: Removed. Tars swarm (the A2A HTTP server) no longer exists; this tombstone replaces stale copies so nobody tries to enable it.
---

# Tars swarm: removed

- Tars swarm, the A2A HTTP server with `/.well-known/agent.json`, was removed in 2026-06 (#131).
- `tars swarm` does not exist. `config.swarm` and `SWARM_*` settings do nothing.
- Do not try to enable, configure, install or restart anything to bring it back.
- For agents that need to message Tars, use the lane relay: the `tars relay` command and the
  `lane-relay` skill.
- Not to be confused with Phosphor swarm, the separate Phosphor feature for lanes delegating to
  each other.
