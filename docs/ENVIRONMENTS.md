# Where to run Router Sync

Start on the host that owns the router database. Run `routersync doctor` and inspect the detected database before considering writes. Use the same account for setup and scheduled runs.

## Evidence by environment

| Environment | CI coverage | Verified with a live router | Still unverified |
| --- | --- | --- | --- |
| Windows | Windows latest and ARM (ARM is advisory) | 9Router 0.6.x | OmniRoute and other versions |
| macOS | macOS latest | No | launchd, live database and recovery |
| Native Linux | Ubuntu x64 and ARM | No | User services, cron and live writes |
| Docker / Compose | Resource-limited Linux CI only | No | Persistent deployment with a router |
| Headless VPS | No dedicated job | No | Logout, reboot and unattended operation |
| Cloud VM | No dedicated job | No | Disk persistence, identity and recovery |

The verify matrix builds, lints and tests on Node 22 and 24. The weak-linux job limits the container to one CPU and 1 GiB of memory. Neither a passing test with fixtures nor a footprint check verifies a real router installation.

## Find the right files

| File | Windows | macOS and Linux |
| --- | --- | --- |
| 9Router SQLite | `<APPDATA>/9router/db/data.sqlite` | `<HOME>/.9router/db/data.sqlite` |
| OmniRoute SQLite | `<HOME>/.omniroute/storage.sqlite` | `<HOME>/.omniroute/storage.sqlite` |
| Router Sync configuration | `<APPDATA>/routersync/config.yaml` | `$XDG_CONFIG_HOME/routersync/config.yaml` or `<HOME>/.config/routersync/config.yaml` |
| Default state | `<HOME>/.routersync` | `<HOME>/.routersync` |

- Select a configuration with `--config` where supported or `ROUTERSYNC_CONFIG`. Set the router's `db.path` there. This is Router Sync configuration, separate from the router's own settings.
- Otherwise use `ROUTERSYNC_9ROUTER_DB` or `ROUTERSYNC_OMNIROUTE_DB`. Legacy overrides include `NINEROUTER_DB_PATH`, `NINE_ROUTER_DB_PATH` and `OMNIROUTE_DB_PATH`. For 9Router an existing `$DATA_DIR/db/data.sqlite` can precede the platform default.
- The CLI does not expose `--db-path`. Use the configuration or environment overrides above.
- Keep `<STATE_DIR>` persistent. The default can be overridden with `ROUTERSYNC_STATE_DIR` for scheduled ticks. Preserve `tick.log`, rotated logs, status and `snapshots/`. A snapshot reference alone does not prove an independent SQLite backup exists. Preserve router-owned backups separately.

## Runbook

1. **Windows.** Review the Task Scheduler example in [examples/schedule](../examples/schedule/). Preview with `routersync schedule install --dry-run`. In auto-safe mode the generated Windows wrapper sets `ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE=1` for the child process. Do not export it globally.
2. **macOS.** Inspect the launchd plist example and preview the user LaunchAgent. Check the service account's home, PATH and log destinations. Start with observation.
3. **Linux.** Preview the user timer with `--scheduler systemd` or use `--scheduler cron` if a user manager is unavailable. Check the example service and timer together. Verify that the job survives logout.
4. **Docker / Compose.** For a host-side reader, bind the router's entire SQLite directory to a host directory and point the reader at that host file. Keep WAL and SHM siblings visible. Prefer a consistent offline copy for read-only tests. Never share a live database over a network filesystem.
5. **Headless VPS.** Use an interactive terminal with a TTY for initial setup. A human must type `consent` for a grant. Schedule installation also requires a TTY except for dry runs. Do not pipe confirmations or grant consent in cron.
6. **Cloud VM.** Follow the guest OS instructions. Attach persistent local storage before starting services. Verify ownership and paths after reboot. Without interactive access, stay in preview mode.

## Gaps and checks before claiming live support

- The generated launchd, systemd and cron entries lack the Windows wrapper's process-specific write flag. Selecting auto-safe alone does not establish write access.
- The repository ships no Dockerfile or Compose deployment. A separate container needs a runtime image, SQLite permissions, persistent configuration and state mounts, and a single scheduler. A disposable container loses unmounted state on replacement.
- On a disposable host, verify discovery, read-only access, tick logs, zero inference calls and lock handling across restarts.
- Before claiming write support, test explicit consent, backup, read-back and restoration on a disposable router. Record OS, router version and observed results.

Sources: `packages/core/src/sqlite/router-paths.ts`, `packages/cli/src/config/loader.ts`, `packages/cli/src/commands/{schedule,consent}.ts` and `.github/workflows/ci.yml`.
