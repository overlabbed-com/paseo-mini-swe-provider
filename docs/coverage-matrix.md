# Coverage matrix

Machine-checked by `npm run check:coverage` (`scripts/check-coverage.mjs`). Each row maps
one advertised capability, timeline kind, control, command, provider option or provider
feature to concrete test ids and the command that runs them. A test id is a repository
path; `path::Class.method` names a Python test method.

| Kind | Name | Test id(s) | Command |
| --- | --- | --- | --- |
| capability | prompt.message | `test/session.test.mjs`, `test/inputs.test.mjs` | `npm test` |
| capability | prompt.command | `test/commands.test.mjs`, `test/session.test.mjs` | `npm test` |
| capability | prompt.image | `test/inputs.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_images_reach_model_as_image_url_content_parts` | `npm test` / `npm run test:bridge` |
| capability | prompt.steer | `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_steer_is_injected_at_next_step_boundary_and_idle_steer_starts_turn` | `npm test` / `npm run test:bridge` |
| capability | session.can_stop_runtime | `test/session.test.mjs` | `npm test` |
| capability | session.archive | `test/store.test.mjs`, `test/session.test.mjs` | `npm test` |
| capability | session.configure | `test/options.test.mjs`, `test/session.test.mjs` | `npm test` |
| capability | session.launch_wrap | `test/session.test.mjs`, `test/provider.test.mjs` | `npm test` |
| capability | session.list | `test/store.test.mjs`, `test/session.test.mjs` | `npm test` |
| capability | session.metrics | `test/timeline.test.mjs`, `test/session.test.mjs` | `npm test` |
| capability | session.persistence | `test/store.test.mjs`, `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` |
| capability | session.revert.conversation | `test/session.test.mjs`, `test/replay.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_rewind_after_compaction_resets_compacted_window` | `npm test` / `npm run test:bridge` |
| capability | session.unarchive | `test/store.test.mjs`, `test/session.test.mjs` | `npm test` |
| capability | permission | `test/session.test.mjs`, `test/security.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_per_action_approval_allows_first_and_denies_second` | `npm test` / `npm run test:bridge` |
| capability | request.cancel | `test/provider.test.mjs`, `test/session.test.mjs` | `npm test` |
| capability | timeline.plugin | `test/client-submission.test.mjs`, `test/timeline.test.mjs` | `npm test` |
| timeline | user_message | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` |
| timeline | assistant_message | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` |
| timeline | reasoning | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` |
| timeline | tool_call | `test/timeline.test.mjs`, `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` |
| timeline | error | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` |
| timeline | notification | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` |
| timeline | compaction | `test/timeline.test.mjs`, `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` |
| timeline | plugin | `test/timeline.test.mjs`, `test/replay.test.mjs`, `test/client-submission.test.mjs`, `test/session.test.mjs` | `npm test` |
| control | costLimit | `test/catalog.test.mjs`, `test/options.test.mjs`, `test/session.test.mjs` | `npm test` |
| control | stepLimit | `test/catalog.test.mjs`, `test/options.test.mjs`, `test/session.test.mjs` | `npm test` |
| control | commandTimeout | `test/catalog.test.mjs`, `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_command_timeout_kills_child_and_turn_continues` | `npm test` / `npm run test:bridge` |
| control | wallTimeLimit | `test/catalog.test.mjs`, `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_wall_time_limit_stops_with_time_exceeded` | `npm test` / `npm run test:bridge` |
| command | compact | `test/commands.test.mjs`, `test/session.test.mjs` | `npm test` |
| command | status | `test/commands.test.mjs`, `test/session.test.mjs` | `npm test` |
| option | python | `test/options.test.mjs`, `test/provider.test.mjs` | `npm test` |
| option | apiBase | `test/options.test.mjs`, `test/security.test.mjs`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_gateway_guard_refuses_unprefixed_and_unknown_models` | `npm test` / `npm run test:bridge` |
| option | modelKwargs | `test/options.test.mjs` | `npm test` |
| option | modelClass | `test/options.test.mjs`, `test/bridge/test_mini_contract.py` | `npm test` / `npm run test:bridge` |
| option | costTracking | `test/options.test.mjs`, `test/bridge/test_mini_contract.py` | `npm test` / `npm run test:bridge` |
| option | whitelist | `test/options.test.mjs`, `test/security.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_whitelist_runs_without_cards_in_confirm_mode` | `npm test` / `npm run test:bridge` |
| option | repoMap | `test/options.test.mjs`, `test/bridge/test_repo_map.py`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_repo_map_preloaded_first_turn_only_and_off` | `npm test` / `npm run test:bridge` |
| option | contextClass | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_manual_compact_and_compaction_disabled_for_full` | `npm test` / `npm run test:bridge` |
| option | contextWindow | `test/options.test.mjs`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_gateway_model_with_configured_window_opens_without_http` | `npm test` / `npm run test:bridge` |
| option | compactThreshold | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_compact_auto_and_resume_restores_context_state` | `npm test` / `npm run test:bridge` |
| option | keepRatio | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_truncate_strategy_and_rewind_after_compaction` | `npm test` / `npm run test:bridge` |
| option | costLimit | `test/options.test.mjs`, `test/session.test.mjs` | `npm test` |
| option | stepLimit | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_step_limit_stop_then_raise_and_continue` | `npm test` / `npm run test:bridge` |
| option | wallTimeLimit | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_wall_time_limit_stops_with_time_exceeded` | `npm test` / `npm run test:bridge` |
| option | commandTimeout | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_command_timeout_kills_child_and_turn_continues` | `npm test` / `npm run test:bridge` |
| option | trajectoryPath | `test/options.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_trajectory_export_and_unwritable_warning` | `npm test` / `npm run test:bridge` |
| feature | auth | `test/security.test.mjs`, `test/provider.test.mjs` | `npm test` |
| feature | redaction | `test/options.test.mjs`, `test/security.test.mjs`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_env_secret_is_redacted_from_frames` | `npm test` / `npm run test:bridge` |
| feature | store | `test/store.test.mjs` | `npm test` |
| feature | installation | `test/provider.test.mjs`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_selftest_reports_version_and_hides_secrets` | `npm test` / `npm run test:bridge` |
| feature | wrap | `test/session.test.mjs`, `test/provider.test.mjs` | `npm test` |
| feature | cancel | `test/provider.test.mjs`, `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_interrupt_kills_process_group_and_next_prompt_works` | `npm test` / `npm run test:bridge` |
| feature | replay | `test/replay.test.mjs`, `test/session.test.mjs` | `npm test` |
| feature | rewind | `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_rewind_after_compaction_resets_compacted_window` | `npm test` / `npm run test:bridge` |
| feature | archive | `test/store.test.mjs`, `test/session.test.mjs` | `npm test` |
| feature | compaction | `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_compact_auto_and_resume_restores_context_state` | `npm test` / `npm run test:bridge` |
| feature | images | `test/inputs.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_images_reach_model_as_image_url_content_parts` | `npm test` / `npm run test:bridge` |
| feature | attachments | `test/inputs.test.mjs` | `npm test` |
| feature | trajectory | `test/bridge/test_improvement_tools.py`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_trajectory_export_and_unwritable_warning` | `npm run test:bridge` |
| feature | eval | `test/bridge/test_improvement_tools.py` | `npm run test:bridge` / `npm run eval:offline` |
| feature | mutation | `test/mutation.test.mjs`, `scripts/tests/mutants/seams.json` | `npm test` / `python3 scripts/mutation-check.py --suite scripts/tests/mutants/seams.json --min-killed 5` |
| feature | ci | `test/packaging.test.mjs` | `npm test` |
| feature | docs | `test/docs.test.mjs` | `npm test` / `npm run check:docs` |
| feature | live acceptance | `test/live/acceptance.mjs`, `test/packaging.test.mjs` | `PASEO_LIVE_ACCEPTANCE=1 node test/live/acceptance.mjs` |
