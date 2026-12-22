# build-paseo-mini-swe-provider

Rebuild mini-swe-agent as a first-class Paseo provider: seam-complete, tested, deployable, and improvable.

**Status:** planning complete and Director-confirmed (spec only); implementation has not started. The next session starts with:

```sh
cd ~/Documents/repos/paseo-mini-swe-provider
openspec instructions apply --change build-paseo-mini-swe-provider --json
```

Read first:

- [proposal.md](proposal.md) — why and what changes.
- [design.md](design.md) — architecture, capability matrix, options, deployment and improvement loop.
- [tasks.md](tasks.md) — ordered implementation groups with verification.
- [artifacts/seams-analysis.md](artifacts/seams-analysis.md) — evidence-backed teardown and seam map.
- [artifacts/bridge-protocol-v2.md](artifacts/bridge-protocol-v2.md) — wire frames, persistence v2, replay, options, defaults and error codes.
- [artifacts/implementation-blueprint.md](artifacts/implementation-blueprint.md) — repository layout, planned test inventory, CI, deployment and eval tasks.
- [artifacts/director-checkpoint.md](artifacts/director-checkpoint.md) — confirmed scope, home and name, logo and v1 refusals.
- `specs/` — eight capability specs: `provider-foundation`, `session-runtime`, `timeline-and-permissions`, `agent-integration`, `rich-inputs`, `security-and-privacy`, `delivery-pipeline`, `improvement-loop`.

Validation: `openspec validate build-paseo-mini-swe-provider --strict`.
