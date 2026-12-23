# Deployment runbook

This runbook covers installing, upgrading, verifying and rolling back the
`mini-swe-provider` Paseo plugin. It is written for the operator on the Paseo daemon host.
The offline implementation session did not perform the live deployment steps; treat each
step as a gate with a readback.

## Install from the published repository

The runtime plugin id stays `mini-swe-provider`; the provider id stays `mini-swe`.

```sh
paseo plugin install git:https://github.com/overlabbed-com/paseo-mini-swe-provider.git
paseo plugin ls
paseo provider diagnostic mini-swe
```

Readback: `paseo plugin ls` must show `mini-swe-provider` running from the repository
source, and `paseo provider diagnostic mini-swe` must report Ready with mini-swe-agent
3.1.0. If the daemon's `python3` cannot import mini-swe-agent, set the `python` provider
option to an interpreter that can.

## Upgrade from the early directory install

Keep the early directory available as rollback until the new release has passed live
acceptance. Install the new repository under the same runtime id, reload the daemon, then
read the same three commands back. Existing session ids and stored v1 records are mapped
in memory for listing; v1 files are never rewritten.

## Live acceptance and release gates

After install, run the opt-in live acceptance suite against the daemon and configured
gateway model:

```sh
MINI_SWE_PYTHON=$PWD/.venv/bin/python PASEO_LIVE_ACCEPTANCE=1 node test/live/acceptance.mjs
```

It writes a JSON report with the Paseo version, mini version, model id, timestamps,
overall status, six automated scenario results and the seven-item `manualPending`
checklist. The harness exits nonzero if any automated scenario fails and zero only when
all six automated scenarios pass. The manual checklist (permission allow/deny, steer,
interrupt, configure, persistence replay, rewind, compaction/metrics) is not covered by
this CLI transport and must be confirmed by hand before release. A release is not called
deployed until the report is recorded under
`openspec/changes/build-paseo-mini-swe-provider/artifacts/live-acceptance.json`, every
automated scenario passes, the manual checklist is checked off, and:

- `paseo plugin ls` shows `mini-swe-provider` running;
- `paseo provider diagnostic mini-swe` reports Ready with mini 3.1.0;
- at least one real prompt produces a visible tool card and submission.

## Rollback

1. Reinstall the early directory plugin under the stable runtime id and reload:

   ```sh
   paseo plugin remove mini-swe-provider
   paseo plugin install /Users/tmiller/repos/mini-swe-provider --id mini-swe-provider
   paseo plugin reload mini-swe-provider
   ```

2. Read back `paseo plugin ls` and `paseo provider diagnostic mini-swe`, then run one
   minimal prompt in a scratch workspace.
3. To return to a previous tagged release of the new repository, check out that tag via
   `paseo plugin install` and repeat the same readback.

Rollback does not delete session history. The sessions directory remains under
`<PASEO_HOME or ~/.paseo>/plugin-data/mini-swe-provider/sessions`.

## Offline verification reference

Before any live step, run `npm ci`, `npm run typecheck`, `npm test`, the Python bridge
suite, `npm run check`, `npm run eval:offline`, and
`openspec validate build-paseo-mini-swe-provider --strict`. Record the actual outputs in
`openspec/changes/build-paseo-mini-swe-provider/artifacts/verification.md`.
