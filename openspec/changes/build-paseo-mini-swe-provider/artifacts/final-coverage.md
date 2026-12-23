# Final coverage confirmation

Recorded 2026-12-23 00:01 UTC (2026-12-22 4:01 PM Pacific) for the offline implementation worktree. This confirmation covers the offline verification layers; the installed-daemon live lane with a gateway model has not been executed and remains pending operator approval.

## Commands run

| Command | Exit | Captured evidence |
| --- | --- | --- |
| `npm ci` | 0 | 321 packages installed; 5 moderate dev-dependency audit advisories |
| `npm run typecheck` | 0 | no diagnostics |
| `npm test` | 0 | 116 tests, 116 pass, 0 fail |
| `npm run check` | 0 | typecheck + 116 Node tests + 64-row coverage + docs + gen drift + mutation selftest + 7/7 mutants killed (min 5) |
| `MINI_SWE_PYTHON="$HOME/.local/mini-swe/bin/python" python3 test/bridge/run_all.py` | 0 | 67 Python tests in 101.416s, OK |
| `MINI_SWE_PYTHON="$HOME/.local/mini-swe/bin/python" python3 scripts/eval.py offline --report evals/reports/offline.json` | 0 | 5/5 offline tasks passed; report matches `evals/baselines/offline.json` |
| `python3 scripts/compare_eval.py evals/baselines/offline.json evals/reports/offline.json --ignore-duration` | 0 | `passed: true`, `regressions: []`, threshold 0.2, `ignoreDuration: true` |
| `openspec validate build-paseo-mini-swe-provider --strict` | 0 | Change is valid |
| `node test/live/acceptance.mjs` (no opt-in) | 2 | expected refusal; no report written |
| `python3 scripts/eval.py live` (no opt-in) | 2 | expected refusal; no report written |

## Feature and integration points

Every row in `docs/coverage-matrix.md` is listed below. Rows marked **passed offline** are exercised by the recorded offline runs above; rows marked **pending live** have their guard/harness tested offline but require the installed Paseo daemon and configured gateway model for the live verdict.

| Kind | Name | Covering test id(s) | Command | Offline status |
| --- | --- | --- | --- | --- |
| capability | prompt.message | `test/session.test.mjs`, `test/inputs.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | prompt.command | `test/commands.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | prompt.image | `test/inputs.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_images_reach_model_as_image_url_content_parts` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| capability | prompt.steer | `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_steer_is_injected_at_next_step_boundary_and_idle_steer_starts_turn` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| capability | session.can_stop_runtime | `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | session.archive | `test/store.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | session.configure | `test/options.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | session.launch_wrap | `test/session.test.mjs`, `test/provider.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | session.list | `test/store.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | session.metrics | `test/timeline.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | session.persistence | `test/store.test.mjs`, `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | session.revert.conversation | `test/session.test.mjs`, `test/replay.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_rewind_after_compaction_resets_compacted_window` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| capability | session.unarchive | `test/store.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | permission | `test/session.test.mjs`, `test/security.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_per_action_approval_allows_first_and_denies_second` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| capability | request.cancel | `test/provider.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| capability | timeline.plugin | `test/client-submission.test.mjs`, `test/timeline.test.mjs` | `npm test` | passed offline (recorded run above) |
| timeline | user_message | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| timeline | assistant_message | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| timeline | reasoning | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| timeline | tool_call | `test/timeline.test.mjs`, `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| timeline | error | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| timeline | notification | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| timeline | compaction | `test/timeline.test.mjs`, `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| timeline | plugin | `test/timeline.test.mjs`, `test/replay.test.mjs`, `test/client-submission.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| control | costLimit | `test/catalog.test.mjs`, `test/options.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| control | stepLimit | `test/catalog.test.mjs`, `test/options.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| control | commandTimeout | `test/catalog.test.mjs`, `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_command_timeout_kills_child_and_turn_continues` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| control | wallTimeLimit | `test/catalog.test.mjs`, `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_wall_time_limit_stops_with_time_exceeded` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| command | compact | `test/commands.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| command | status | `test/commands.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| option | python | `test/options.test.mjs`, `test/provider.test.mjs` | `npm test` | passed offline (recorded run above) |
| option | apiBase | `test/options.test.mjs`, `test/security.test.mjs`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_gateway_guard_refuses_unprefixed_and_unknown_models` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | modelKwargs | `test/options.test.mjs` | `npm test` | passed offline (recorded run above) |
| option | modelClass | `test/options.test.mjs`, `test/bridge/test_mini_contract.py` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | costTracking | `test/options.test.mjs`, `test/bridge/test_mini_contract.py` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | whitelist | `test/options.test.mjs`, `test/security.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_whitelist_runs_without_cards_in_confirm_mode` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | repoMap | `test/options.test.mjs`, `test/bridge/test_repo_map.py`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_repo_map_preloaded_first_turn_only_and_off` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | contextClass | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_manual_compact_and_compaction_disabled_for_full` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | contextWindow | `test/options.test.mjs`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_gateway_model_with_configured_window_opens_without_http` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | compactThreshold | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_compact_auto_and_resume_restores_context_state` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | keepRatio | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_truncate_strategy_and_rewind_after_compaction` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | costLimit | `test/options.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| option | stepLimit | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_step_limit_stop_then_raise_and_continue` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | wallTimeLimit | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_wall_time_limit_stops_with_time_exceeded` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | commandTimeout | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_command_timeout_kills_child_and_turn_continues` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| option | trajectoryPath | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_trajectory_export_and_unwritable_warning` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| feature | auth | `test/security.test.mjs`, `test/provider.test.mjs` | `npm test` | passed offline (recorded run above) |
| feature | redaction | `test/options.test.mjs`, `test/security.test.mjs`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_env_secret_is_redacted_from_frames` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| feature | store | `test/store.test.mjs` | `npm test` | passed offline (recorded run above) |
| feature | installation | `test/provider.test.mjs`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_selftest_reports_version_and_hides_secrets` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| feature | wrap | `test/session.test.mjs`, `test/provider.test.mjs` | `npm test` | passed offline (recorded run above) |
| feature | cancel | `test/provider.test.mjs`, `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_interrupt_kills_process_group_and_next_prompt_works` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| feature | replay | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| feature | rewind | `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_rewind_after_compaction_resets_compacted_window` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| feature | archive | `test/store.test.mjs`, `test/session.test.mjs` | `npm test` | passed offline (recorded run above) |
| feature | compaction | `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_compact_auto_and_resume_restores_context_state` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| feature | images | `test/inputs.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_images_reach_model_as_image_url_content_parts` | `npm test` / `npm run test:bridge` | passed offline (recorded run above) |
| feature | attachments | `test/inputs.test.mjs` | `npm test` | passed offline (recorded run above) |
| feature | trajectory | `test/bridge/test_improvement_tools.py`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_trajectory_export_and_unwritable_warning` | `npm run test:bridge` | passed offline (recorded run above) |
| feature | eval | `test/bridge/test_improvement_tools.py` | `npm run test:bridge` / `npm run eval:offline` | passed offline (recorded run above) |
| feature | mutation | `test/mutation.test.mjs`, `scripts/tests/mutants/seams.json` | `npm test` / `python3 scripts/mutation-check.py --suite scripts/tests/mutants/seams.json --min-killed 5` | passed offline (recorded run above) |
| feature | ci | `test/packaging.test.mjs` | `npm test` | passed offline (recorded run above) |
| feature | docs | `test/docs.test.mjs` | `npm test` / `npm run check:docs` | passed offline (recorded run above) |
| feature | live acceptance | `test/live/acceptance.mjs`, `test/packaging.test.mjs` | `PASEO_LIVE_ACCEPTANCE=1 node test/live/acceptance.mjs` | pending live (opt-in refusal, dry-run schema and docs lint passed offline) |

## Live lane status

Live acceptance (`PASEO_LIVE_ACCEPTANCE=1 node test/live/acceptance.mjs`), live deployment steps `7.1`-`7.5`, live eval baseline `8.3`, and the repoMap A/B experiment `8.4` were not run. `evals/baselines/live.json` is an honest `not_run` placeholder and `docs/experiments/0001-repo-map.md` records a not-run verdict. No live performance claim is made here. The live coverage confirmation required by task `9.1` remains incomplete until that report exists.
