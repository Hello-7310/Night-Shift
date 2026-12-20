# Target Repository Placeholder

Place or clone a **real** repository (1,000+ lines of your own project or an open-source fork) into this directory, or point `TARGET_REPO_PATH` in `.env` at its path on disk.

> **Important:** Per hackathon rules, do **not** generate synthetic code with planted bugs here. Use a real codebase scanned by SonarQube Cloud.

## Quick Setup

```bash
# Option A: clone a fork directly into target/
git clone https://github.com/<your-username>/<real-project>.git target

# Option B: point .env at an existing local checkout
TARGET_REPO_PATH=/path/to/your/real-project
```

Make sure the target repo:
1. Has a working test command configured via `TARGET_TEST_COMMAND` in `.env`.
2. Is connected to SonarQube Cloud with GitHub Actions analyzing pushes and PRs.
3. Has a clean default branch (`TARGET_BASE_BRANCH`, typically `main`).
