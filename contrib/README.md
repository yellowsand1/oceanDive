# awesome-dsh-plugin submission file

`yellowsand1__oceanDive.yml` is the ready-to-submit entry for
[awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin).

Before opening a PR that adds it as `data/plugins/yellowsand1__oceanDive.yml`:

1. Push this repository to `https://github.com/yellowsand1/oceanDive` (the URL in the entry). The `tarball` field
   points at the `v0.2.0` GitHub Release asset built by `.github/workflows/release.yml`.
2. Add the `dsh-plugin` topic to the repository.
3. Make sure the repository is at least one day old (CI check) and that `dsh.bundle` stays declared in `package.json`.
4. Optionally preview locally in an awesome-dsh-plugin checkout:
   `npm ci && cp <this file> data/plugins/yellowsand1__oceanDive.yml && node scripts/generate-readme.mjs`
   (the generator runs the same entry validation as CI; do not commit generated README changes).

The description states only what the code does: eleven `oceandive_*` tools, one runtime Skill, a bundled Freefall Python
runtime (with an external Freefall brain as an option), offline safety-verdict preview (`oceandive_check`) and
instant-command matching (`oceandive_instant`), typed decisions (`oceandive_decide`) and task management
(`oceandive_run_task`, `oceandive_task_status`, `oceandive_tasks`, `oceandive_stop`, `oceandive_set_mode`).
