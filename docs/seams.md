# Seam map

Every row names the code location and the test id(s) that exercise it. Seam names in
`server/bridge/adapter.py` are mini-swe-agent 3.1.0 public classes, config fields and
methods; the contract test (`test/bridge/test_mini_contract.py`) fails if a required
symbol, field or signature changes.

## Paseo → provider inputs and events

### Advertised capability seams

| Capability | Provider side | Test id(s) |
| --- | --- | --- |
| `prompt.message` | `server/internal/session.ts` (`handlePrompt`), `server/internal/inputs.ts` | `test/session.test.mjs`, `test/inputs.test.mjs` |
| `prompt.command` | `server/internal/commands.ts`, `server/internal/session.ts` (`runCommand`) | `test/commands.test.mjs` |
| `prompt.image` | `server/internal/inputs.ts` (`validateImagePart`), `server/bridge/adapter.py` (`user_content`) | `test/inputs.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_images_reach_model_as_image_url_content_parts` |
| `prompt.steer` | `server/internal/session.ts` (`handlePrompt`), `server/bridge/adapter.py` (`PaseoAgent.queue_steer`) | `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_steer_is_injected_at_next_step_boundary_and_idle_steer_starts_turn` |
| `session.can_stop_runtime` | `server/internal/session.ts` (`canStopRuntime`) | `test/session.test.mjs` |
| `session.archive` / `session.unarchive` | `server/internal/store.ts` (`archiveSession`) | `test/store.test.mjs` |
| `session.configure` | `server/internal/session.ts` (`configure`), `server/internal/options.ts` | `test/options.test.mjs`, `test/session.test.mjs` |
| `session.launch_wrap` | `server/provider.ts` (`wrap`), `server/internal/bridge.ts` (`BridgeProcess.start`) | `test/session.test.mjs`, `test/provider.test.mjs` |
| `session.list` | `server/internal/store.ts` (`listSessions`) | `test/store.test.mjs` |
| `session.metrics` | `server/internal/session.ts` (`emitSessionMetrics`) | `test/timeline.test.mjs`, `test/session.test.mjs` |
| `session.persistence` | `server/internal/store.ts`, `server/internal/session.ts` (`emitPersistence`) | `test/store.test.mjs`, `test/session.test.mjs` |
| `session.revert.conversation` | `server/internal/session.ts` (`revert`), `server/bridge/adapter.py` (`Adapter.rewind`) | `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_rewind_after_compaction_resets_compacted_window` |
| `permission` | `server/internal/session.ts` (`answerPermission`, permission frame) | `test/session.test.mjs` |
| `request.cancel` | `server/provider.ts` (`controllersByRequest`) | `test/provider.test.mjs` |
| `timeline.plugin` | `client/submission.tsx`, `index.client.tsx`, `server/internal/timeline.ts` | `test/client-submission.test.mjs` |

| Paseo input / event | Where handled | Test id(s) |
| --- | --- | --- |
| `catalog` / `catalog` event | `server/provider.ts` (`dispatch`, `probe`) | `test/provider.test.mjs`, `test/catalog.test.mjs` |
| `sessions` / `sessions` event | `server/provider.ts` → `server/internal/store.ts` (`listSessions`) | `test/store.test.mjs`, `test/session.test.mjs` |
| `session.open` → `session.opened`, `session.config`, `session.commands`, `session.ready` | `server/internal/session.ts` (`open`, `openBridge`) | `test/session.test.mjs` |
| `session.prompt` (message, command, image, steer, outputSchema) | `server/internal/session.ts` (`handlePrompt`), `server/internal/inputs.ts` (`preparePrompt`) | `test/session.test.mjs`, `test/inputs.test.mjs`, `test/commands.test.mjs` |
| `session.permission` → `session.permission` / `session.permission_resolved` | `server/internal/session.ts` (`answerPermission`, `handleFrame permission`) | `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_per_action_approval_allows_first_and_denies_second` |
| `session.configure` → `session.config` | `server/internal/session.ts` (`configure`), `server/internal/options.ts` | `test/options.test.mjs`, `test/session.test.mjs` |
| `session.revert` → `session.persistence`, `session.metrics` | `server/internal/session.ts` (`revert`), `server/internal/replay.ts` | `test/session.test.mjs`, `test/replay.test.mjs` |
| `session.interrupt` → `request.completed`, canceled turn | `server/internal/session.ts` (`interrupt`) | `test/session.test.mjs`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_interrupt_kills_process_group_and_next_prompt_works` |
| `session.archive` / `session.unarchive` | `server/provider.ts` → `server/internal/store.ts` (`archiveSession`) | `test/store.test.mjs`, `test/session.test.mjs` |
| `session.can_stop_runtime` | `server/internal/session.ts` (`canStopRuntime`) | `test/session.test.mjs` |
| `session.close` / connection `close` | `server/internal/session.ts` (`close`), `server/provider.ts` (`close`) | `test/session.test.mjs` |
| `request.cancel` | `server/provider.ts` (`controllersByRequest`), `server/internal/session.ts` (`cancelRequest`) | `test/provider.test.mjs` |
| `timeline.item` renderers | `server/internal/timeline.ts`, `client/submission.tsx`, `index.client.tsx` | `test/timeline.test.mjs`, `test/client-submission.test.mjs` |
| `session.persistence` v2 | `server/internal/store.ts`, `server/internal/replay.ts` | `test/store.test.mjs`, `test/replay.test.mjs`, `test/session.test.mjs` |
| `session.usage` / `session.metrics` | `server/internal/session.ts`, `server/internal/timeline.ts` | `test/timeline.test.mjs`, `test/session.test.mjs` |

## Provider → mini-swe-agent seams

| mini symbol / field | Where used | Test id(s) |
| --- | --- | --- |
| `DefaultAgent`, `AgentConfig` (`system_template`, `instance_template`, `step_limit`, `cost_limit`, `wall_time_limit_seconds`, `max_consecutive_format_errors`, `context`) | `PaseoAgent(DefaultAgent)`, `Adapter.open` in `server/bridge/adapter.py` | `test/bridge/test_mini_contract.py`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_step_limit_stop_then_raise_and_continue` |
| `DefaultAgent.query` / `step` / `format_observation_messages` / `add_messages` | `PaseoAgent.run_turn` uses mini's own `step()` loop; no monkey-patched methods | `test/bridge/test_mini_contract.py`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_turn_tool_and_submission` |
| `execute_actions` override for per-action approval | `PaseoAgent.execute_actions` | `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_per_action_approval_allows_first_and_denies_second` |
| `LocalEnvironment`, `LocalEnvironmentConfig` (`cwd`, `env`, `timeout`) | `ContainedEnvironment(LocalEnvironment)` in `adapter.py` | `test/bridge/test_mini_contract.py`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_command_timeout_kills_child_and_turn_continues` |
| `Submitted`, `LimitsExceeded`, `TimeExceeded`, `FormatError`, `UserInterruption` | `PaseoAgent.run_turn` exception handling | `test/bridge/test_bridge_unit.py`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_wall_time_limit_stops_with_time_exceeded` |
| `LitellmModel`, `LitellmTextbasedModel`, `LitellmModel.abort_exceptions`, `context_window`, `model_kwargs`, `cost_tracking` | `PaseoLitellmModel` / `PaseoLitellmTextbasedModel` in `adapter.py` | `test/bridge/test_mini_contract.py`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_gateway_model_missing_context_window_is_a_clear_error` |
| `DeterministicToolcallModel` | deterministic model in `adapter.py`, `scripts/eval.py`, bridge tests | `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_multi_turn_continues_history_and_seeds_system_once` |
| `get_context_manager`, `CompactContext`, `TruncateContext`, `FullContext`, `estimate_context_tokens` | `ObservedContext` wrapper in `adapter.py` | `test/bridge/test_mini_contract.py`, `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_compact_auto_and_resume_restores_context_state` |
| `get_template_vars`, `serialize` (agent/model/environment/context) | `Adapter.snapshot`, `write_trajectory` | `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_trajectory_export_and_unwritable_warning` |
| `MSWEA_SILENT_STARTUP`, `litellm.suppress_debug_info` | `server/bridge/mini_bridge.py`, `adapter.py` | `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_selftest_reports_version_and_hides_secrets` |
| `MSWEA_MODEL_NAME`, `MINI_SWE_MODELS`, `MINI_SWE_THINKING` | `server/internal/catalog.ts`, `server/bridge/mini_bridge.py` (`hello`) | `test/catalog.test.mjs`, `test/provider.test.mjs` |
| `MINI_SWE_BRIDGE` override / embedded bridge materialisation | `server/internal/bridge.ts`, `scripts/gen-bridge-source.mjs` | `test/embedded-source.test.mjs`, `test/provider.test.mjs` |

## Security and privacy seams

| Boundary | Where enforced | Test id(s) |
| --- | --- | --- |
| Paseo inputs / outbound events | `server/provider.ts` (`parseProviderInput`, `parseProviderEvent`, `requireProviderCapabilities`), `server/internal/frames.ts` | `test/provider.test.mjs`, `test/session.test.mjs` |
| Option secret rejection and env-value redaction | `server/internal/options.ts`, `server/internal/session.ts`, `server/bridge/adapter.py` (`redact_text`) | `test/options.test.mjs`, `test/security.test.mjs`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_env_secret_is_redacted_from_frames` |
| Gateway routing guard | `server/internal/session.ts` (`modelGuard`), `server/bridge/adapter.py` (`guard_model`) | `test/security.test.mjs`, `test/bridge/test_bridge_unit.py::BridgeUnitTests.test_gateway_guard_refuses_unprefixed_and_unknown_models` |
| Path-safe atomic store | `server/internal/store.ts` (`filenameFor`, `atomicWrite`, `saveSession`) | `test/store.test.mjs` |
| Process containment | `ContainedEnvironment.execute`, `BridgeProcess.close`, `terminateProcess` in `server/internal/bridge.ts` | `test/bridge/test_bridge_e2e.py::BridgeE2ETests.test_interrupt_kills_process_group_and_next_prompt_works`, `test/session.test.mjs` |
| Version gate | `server/bridge/mini_bridge.py` (`hello`/`PROTOCOL`), `server/internal/session.ts` (`isSupportedMiniVersion`) | `test/bridge/test_bridge_unit.py`, `test/session.test.mjs` |
