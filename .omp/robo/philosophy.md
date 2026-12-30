omp-cloud serves one owner. Each thread runs in a vibemon (`vmon`) microVM. See `AGENTS.md`, `docs/architecture.md` and `docs/security.md`.

- Keep provider logins in the broker and Git credentials on the service. Give the VM a per-thread gateway client, not the owner's login. NEVER put secrets in vmon egress rules or network metadata: sandbox reads expose them.
- `service.json` bootstraps the service. Runtime policy lives in the settings database; `src/settings/tighten.ts` can only narrow it. Enforce read-only at provisioning and push, not through prompt text or shell patterns.
- Pause only idle guests. Recover a lost VM from the last result bundle and packed session. Reconcile against listed sandboxes for this service ID; webhooks can be lost.
- Keep `docs/api.md` in step with the service, plugin and ACP client. Advance `API_VERSION` for contract additions and advertise new client capabilities in `whoami`.
