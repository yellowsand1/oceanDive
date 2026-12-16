# Vendored Freefall runtime

This directory contains the unmodified Python brain of Freefall 0.2.0, vendored
so the oceanDive dsh plugin can launch its own local runtime without a separate
Freefall installation.

- Upstream: https://github.com/walidboulanouar/freefall (fork: https://github.com/yellowsand1/freefall)
- Commit: `49a36d7b450b8f146618f6f240d7ba27dfef876b` ("Freefall 0.2.0: Windows MSI with a PSF-signed Python, agent commands ask, localized app names, and menus targeted first")
- License: MIT (see `LICENSE`)
- Copied: `src/freefall/` (96 Python files), `LICENSE`, `pyproject.toml`
- Not copied: the macOS app, Rust clients, protocol fixtures, tests, docs

`python/oceandive_runtime.py` imports `freefall` from `src/` and uses Freefall's
local `Session`, capture backends and input backends. `requirements-runtime.txt`
pins the subset of Freefall's dependencies needed for that local runtime; the
plugin's runtime bootstrap installs it into a private virtual environment.

Do not edit the files in `src/freefall/`; keep them identical to upstream so the
differential oracle (which runs the same modules from a Freefall checkout) and
local runtime stay comparable.
