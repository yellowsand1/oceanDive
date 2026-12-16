# Changelog

## Unreleased

- Real dsh integration check (`scripts/dsh-integration.mjs` + `tests/dsh/probe.mjs`) wired into CI: boots a web
  profile on dsh 0.2.2-rc.1, drives all eleven `oceandive_*` tools through `ctx.tools.execute` against a fake control
  socket, and checks the image attachment and schema rejections.

## 0.1.0 (2026-12-16)

First release.

- Cordis service `ctx.oceandive` (`OceanDiveService`) provided by the `oceanDive` bundle (`cordis.patch.yml` row `id: oceandive`).
- Eleven model-facing tools: `oceandive_observe`, `oceandive_act`, `oceandive_instant`, `oceandive_check`, `oceandive_decide`,
  `oceandive_run_task`, `oceandive_task_status`, `oceandive_tasks`, `oceandive_point`, `oceandive_stop`, `oceandive_set_mode`.
- Runtime Skill `oceandive` with the workflow, command grammar, modes and safety rules (disable with `skill: false`).
- Control-channel client for a running Freefall 0.2.x brain: POSIX unix socket `~/.freefall/control-<port>.sock`, Windows
  endpoint file `~/.freefall/control-<port>.json` with loopback token, NDJSON request/response, timeouts and `AbortSignal`.
- TypeScript port of Freefall's pure logic: command lines, draw lines, key names, open links, platforms, instant commands,
  decision contract, offline local decider, safety gate, stream guard.
- Offline tools: `oceandive_check` (safety gate preview with the local heuristic decider) and `oceandive_instant` (instant
  grammar match and plan).
- `oceandive_observe` saves the frame through dsh's attachment service and renders it as an image block; frame pixel
  dimensions are read from the JPEG SOF header.
- Differential oracle (`scripts/oracle.py`, 1,440 cases) generated from Freefall 0.2.0's Python modules and replayed by
  `tests/oracle.test.ts`; bridge and plugin tests use fake unix/loopback control servers and real Cordis contexts.
- Configuration: `port`, `socketPath`, `timeoutMs`, `skill`, and `check.{confirmations,threshold,levels,platform,fastPath,timeoutMs}`.
- GitHub Actions CI (Node 22.19 / 24 tests, Freefall 0.2.0 oracle-drift check, tarball and dsh 0.2.2-rc.1 install smoke
  checks), a tag-triggered Release workflow that attaches `oceanDive-<version>.tgz` and its SHA-256 checksum to the
  GitHub Release, and weekly Dependabot updates.
