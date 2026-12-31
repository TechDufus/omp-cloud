# Development

[README](../README.md) · [Documentation index](../README.md#documentation)

How the repository is laid out, and the commands that build, test and check it.

## Layout

| Path | |
|---|---|
| `src/` | Service: `server/` HTTP, `store/` SQLite + blobs, `runner/` VMs and omp (`runner/vm-extension/`: the VM extension uploaded into every VM and loaded with `-e`), `settings/` run-time settings, `git/` base fetches and pushes, `dashboard/` dashboard listener and web client, `pairing/` remote-listener identity and pairing codes, `update/` the updater, `vmon/`, `gateway/`, `auth/` |
| `src/setup/` | `omp-cloud setup`, `doctor`, `login` and `uninstall`: preflight, the root part (`system.ts`, run as `sudo -- omp-cloud setup system`), the user part (config, TLS, units, plugin, health, login). Every probe is injected, so its tests (`*.test.ts` beside it) run in a temp directory |
| `install.sh` | The `curl \| sh` installer: POSIX sh, downloads and verifies the release binary, then runs `omp-cloud setup` |
| `plugin/` | The `/cloud` plugin (standalone package). Its runtime imports of omp, and those of the VM extension in `src/runner/vm-extension/`, must be ones a compiled omp serves; `plugin/test/host-imports.test.ts` fails otherwise |
| `acp/` | `omp-cloud acp`, the Agent Client Protocol agent: `agent.ts` (the protocol's methods), `session.ts` (a thread as a session: prompts, the follow, questions), `render.ts` (events as session updates), `environment.ts` (the connection, handoff and pull; the seam its tests replace), `main.ts` (stdio). It imports `plugin/src/`, and only `src/bin.ts` and `src/cli.ts` import it |
| `infra/` | `vmon-install.sh` (the root helper `setup` installs) and `vmon.json` (the vibemon pin) |
| `scripts/` | `backup.ts` (`mise run backup`), `dashboard-dev.ts` (`mise run dashboard:dev`), `cleanhost.ts` (`mise run cleanhost`), `template.ts` (`mise run template`), `release.ts` (`mise run release:build`, `mise run release`) with `embed-natives.ts` and `notices.ts`, `smoke.sh` (`mise run smoke`), `vmon-restart-check.ts`, `showcase/` (the README screenshot captures) |
| `scripts/parity/` | `mise run parity:capture`: the native-parity harness (`capture.ts` the session, `terminal.ts` the pty and tmux drivers, `tsp.ts` the replay of omp's Tern-protocol record, `provider.ts` the scripted fake model, `summary.ts` the table) |
| `test/` | End-to-end scenarios (`scenario.ts`, `plugin-scenario.ts`, `update-scenario.ts`, `install-scenario.ts`) with their shared `run-lock.ts`, `cleanhost/`, the deterministic fake model (`fake-provider.ts`) and an ACP host for the scenarios (`acp-client.ts`) |
| `dev/` | Developer tools (`mise run dev:local`, `dev:play`, `dev:provider`); not part of the service |
| `site/` | The website (`mise run site:build`, `site:dev`): a static Bun + React build of the landing page (copy read from sections of `README.md`), `docs/*.md` and `CHANGELOG.md` in the dashboard's UI kit. `nav.ts` is the docs sidebar and must list every `docs/*.md` |
| [`docs/api.md`](api.md) | HTTP API contract |
| [`docs/install.md`](install.md) | The install: requirements, `omp-cloud setup`, login, doctor, uninstall |
| [`docs/architecture.md`](architecture.md) | How it works, the design reasons and the known limitations |

## Commands

```sh
mise run test              # unit tests (bun test --parallel --no-isolate); `bun test src/setup` runs the setup, doctor and uninstall tests alone
mise run typecheck         # tsc --noEmit, service, dashboard client and website
mise run smoke             # curl the API of a fresh service, no VM
mise run scenario          # API end to end on local vmon, fake model
mise run plugin:scenario   # real local omp + plugin installed from the release bundle through a marketplace → fresh service on local vmon
mise run parity:capture    # native-parity harness on a real omp, fake model, throwaway service on local vmon (~14 min: two passes of ~7); `-- --assert`, `--only native|ansi`, `--no-cloud`
mise run update:scenario   # the updater against real compiled releases and a throwaway user unit (no VM, no model; minutes)
mise run install:scenario  # the installer on a clean Debian 13 VM (nested KVM; tens of minutes); `-- --no-nested` for a host whose nested KVM kills the VM
mise run cleanhost -- list # clean Debian 13 VMs on the local vmon (team omp-cloud-test): create, exec, put, get, destroy, list, template, nested
mise run release:build     # dist/: the two executables, sha256 sidecars, release.json, notes.md, THIRD-PARTY-NOTICES.txt and its sidecar
mise run infra:up          # omp-cloud setup --checkout: this checkout as the service host (one sudo prompt); infra:down is uninstall --checkout
mise run serve             # service in the foreground (stop the omp-cloud unit first)
mise run dashboard:dev     # the dashboard on seeded data (temp service, runner off); prints a sign-in link
mise run dashboard:dev -- --as=full     # sign in as a paired device with full access (`--as=threads`: threads-only; default `owner`)
mise run site:build        # the website into site/dist/; fails on a broken internal link or anchor, a doc missing from site/nav.ts or a README section the landing reads
mise run site:dev          # the website at http://127.0.0.1:4321, rebuilt on change; `-- --base /omp-cloud/` serves it under a subpath
```

`dashboard:dev` signs in as the owner by default. `--as=full` or `--as=threads` (or `OMP_CLOUD_DASHBOARD_DEV_AS`) instead seeds a paired device with that access and starts the plugin's `DashboardForwarder` in front of the service, as `/cloud dashboard` does on a paired machine; the printed sign-in link is the forwarder's, and the dashboard then behaves as it does for such a device (the header badge, locked pages, read-only Settings, an update pill without a button). With `--update=<state>` the forwarder relays through the update front. The fake vmon also answers vibemon's admin API (`GET /admin/cluster` and `/admin/teams` with `X-Admin-Token: dev-admin`: a server and a laptop that are ready and a second laptop that went quiet on an older vibemon, so 24 vCPUs, 96 GiB, `2 of 3 ready` and `vibemon versions differ`), and a fake broker lists provider logins, so the VMs page's Capacity card and the Logins page's Logged in table have data. `service.json` there names `vmon.clusterAddress` `192.168.1.20`, so the Add a machine footer shows a join command. Pairing from the Devices page needs the remote listener, which the harness does not run.

`update:scenario` sets `update.ompUnits` to `[]` in its throwaway database, so its apply never queries or restarts a broker or gateway unit. It refuses to start when an apply could reach live units in another way (a vibemon that is not the pin, an apply already running).

`plugin:scenario` loads the plugin the way users get it: the release's bundle files (`.omp-plugin/marketplace.json` and `plugin/`, no `node_modules`) are added as a local marketplace and installed into an isolated omp, and step 0 asserts that the real `/cloud` registers. A plugin linked from a checkout would hide an import a compiled omp does not serve; `plugin/test/host-imports.test.ts` (part of `mise run test`) catches those directly.

`parity:capture` runs one scripted session on a real omp with the plugin, the fake model and a throwaway service, once through a pty that speaks Tern's protocol and once in tmux with `PI_TUI_NATIVE=0` (omp then paints the same node tree with pi-tui's terminal painters), and writes `/tmp/parity/` (`--out <dir>`). It counts the `rows` nodes omp-cloud causes (pre-painted rows where a view should draw structured nodes) (`--assert` exits 1 on any, or on an incomplete cloud job view) and compares a cloud job's tiles and `/jobs` widget with a native job's. It runs the service from a `git archive HEAD` snapshot (`--live-service` uses the working tree, `--plugin head` the committed plugin as a baseline). `scenario`, `plugin:scenario`, `update:scenario`, `install:scenario` and `parity:capture` share the local vmon and the gateway clients file, so each takes one run lock (`test/run-lock.ts`, the pid file `~/.local/share/omp-cloud/scenario.lock`): a second run refuses to start with a message naming the holder (exit 2), and a lock whose process is gone is taken over. `parity:capture --no-cloud` takes none.

`scenario` ends with step `AH`, which runs `omp-cloud acp` of the checkout (`bun src/bin.ts acp`) as an editor would, from an empty home: a first prompt that hands off uncommitted work, a long reply read both from the agent and as `event: text` messages of the event stream, a result and `/pull`, a question and its answer, and a reload in a second process. `OMP_CLOUD_ACP_BIN=dist/omp-cloud-linux-x86_64 mise run scenario` adds step `AH2`, a first prompt through that release binary: the handoff is the part of the agent that bundles omp's own modules, so run it after a change of the omp packages.

`install:scenario` and `cleanhost` use the dedicated vibemon team `omp-cloud-test` (key `~/.config/omp-cloud/vmon-test.key`) and never touch the live team or units. On a host whose nested KVM kills the clean VM (`mise run cleanhost -- nested` says so), `install:scenario -- --no-nested` proves everything but the template build and a real turn. `infra:up -- --no-login` and the other `omp-cloud setup` flags pass through ([Install](install.md)).

The website renders the Markdown files themselves, so a doc reads the same on GitHub and on the site. Its build checks every link between them: a link to a heading that does not exist fails it, as does a new `docs/*.md` that `site/nav.ts` does not list. The landing page reads `README.md`'s sections `What you get`, `A tour` (`In omp`, `The dashboard`, `In Tern`), `How it works` (four `**Lead.**` steps), `Quickstart` (with an `sh` block), `Security model` and `Related projects`; renaming one fails the build with the section's name. The build also copies `install.sh` to the site root, so the installer is served at `<site>/install.sh` from the same `main` as `raw.githubusercontent.com`. `.github/workflows/pages.yml` deploys it to GitHub Pages on every push to `main` that touches its inputs, and skips while the repository is private.

`mise tasks` lists the rest. Contributor and agent notes: [`AGENTS.md`](../AGENTS.md).

