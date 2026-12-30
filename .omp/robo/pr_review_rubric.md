Trace the GitHub diff against the trusted default branch and `docs/security.md`. Rank demonstrated privilege or credential leaks and lost work above compatibility and documentation gaps.

- Block new privileged routes missing `requireScope`. Check `threads` denial and revocation on the next request. Keep API and dashboard loopback-only, remote device TLS pinned and the gateway source refused.
- Block widened guest access: node traffic to the service IP is limited to TCP 4000/4100. Preserve `--vmm-user`, the one-tag root helper and the `infra/vmon.json` pin. A wildcard host listener can expose a service to VMs.
- Trace `policy.readOnly` through `provisionVm` and `PushStep`: no MCP config or proxy token, push, push question or PR. Scoped secrets still reach the VM. Check retry and restore paths for duplicate side effects or lost bundles.
- Look for denial and failure cases using `SetupContext` or the updater's `CommandRunner`, not live units. Flag CLI database migrations: only the service migrates. Check affected docs and one operator-facing `CHANGELOG.md` bullet under `## Unreleased` for user-visible changes.
