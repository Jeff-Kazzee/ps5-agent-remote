# Feature map

`tests/test_mcp_server.py` exercises MCP tools against a fake HTTP server.
`tests/test_input_release.py` runs the input handlers against a recording
controller and prints the longest in-process release time. With Playwright
and Chrome installed, run `node --test tests/browser-release.test.cjs` for
browser checks with fake transports. Manual steps refer to `SKILL.md` part 2.

## MCP tools (`mcp_server.py`)

All ten: `test_server_lists_exactly_the_ten_tools`,
`test_every_tool_sets_all_four_hints_as_booleans`,
`test_hints_match_what_each_handler_does`, and the probe's `tools/list` checks.

| Tool | Proved by | Manual step |
|---|---|---|
| `ps5_look` | `test_ps5_look_returns_screenshot_and_status`, `test_ps5_look_reports_server_error_without_image`, `test_ps5_look_tells_the_agent_when_remote_server_is_down`, `test_ps5_look_tells_the_agent_when_remote_server_times_out`, probe `ps5_look without server` | 3 |
| `ps5_play` | `test_ps5_play_sends_steps_and_returns_frames`, `test_ps5_play_reports_failure`, `test_ps5_play_rejects_unknown_button` | 7 |
| `ps5_assist` | `AssistToolTest`, `test_assist.py`, probe | Player-approved Games route only |
| `ps5_press` | `test_ps5_press_sends_buttons_and_looks`, `test_ps5_press_without_look`, `test_ps5_press_reports_failure`, `test_assist_id_is_scoped_to_one_press_and_never_retried` | 7 |
| `ps5_type` | `test_ps5_type_sends_text_and_appends_hint`, `test_ps5_type_reports_failure` | 2, 7 |
| `ps5_home` | `test_ps5_home_goes_home_and_looks`, `test_ps5_home_reports_failure` | 2, 7 |
| `ps5_power` | `test_ps5_power_on_wakes`, `test_ps5_power_rest_sends_rest`, `test_ps5_power_rejects_unknown_state` | 7 |
| `psn_now_playing` | `test_psn_now_playing_returns_presence`, `test_psn_tools_turn_non_json_into_an_error` | 7 |
| `psn_library` | `test_psn_library_passes_query_limit_and_refresh`, `test_psn.py` | 3 |
| `psn_store_search` | `test_psn_store_search_passes_query_and_limit`, `test_psn.py` | 7 |

## Server routes (`server.py`)

| Route | Client side proved by | Server side |
|---|---|---|
| `GET /` | `PageTests` | 1 |
| `GET /setup` | `browser-setup.test.cjs` | `setup-windows` workflow |
| `GET /api/setup` | `browser-setup.test.cjs`, `LaunchTests` | `setup-windows` workflow |
| `POST /api/setup/find` | `browser-setup.test.cjs` | `FindTests`. A changed address needs a real PS5 |
| `POST /api/setup/start-with-windows` | `browser-setup.test.cjs` | `AutostartTests`, `setup-windows` workflow |
| `POST /api/setup/quit` | `browser-setup.test.cjs` | `setup-windows` workflow |
| `GET /api/state` | `test_ps5_look_returns_screenshot_and_status` (status line) | 2 |
| `GET /api/activity` | none | 2, the page's Activity feed |
| `GET /api/debug` | none | 7 |
| `POST /api/sign-in` | `browser-setup.test.cjs`, `CodeTests` | 6 |
| `POST /api/link` | `browser-setup.test.cjs` | 6 |
| `GET /api/screen.jpg` | `ps5_look` tests, `Live view updates smoothly` browser test, `test_picture.py` | 2, 3 |
| `POST /api/assist` | `test_assist_observations_and_single_use_picture` | `AssistTests`, browser Stop regression |
| `POST /api/press` | `ps5_press` tests, probe route check | 7. The page sends presses over `/ws`, not this route |
| `POST /api/text` | `ps5_type` tests, probe route check | 2, 7 |
| `POST /api/play` | `ps5_play` tests | 7 |
| `POST /api/action/home` | `ps5_home` tests, probe route check | 2, 7 |
| `POST /api/action/wake`, `rest` | `ps5_power` tests, probe route check | 7 |
| `POST /api/action/connect`, `disconnect` | none | 7 |
| `POST /api/action/release` | none | `test_input_release.py` covers press, play, text, stop and takeover |
| `GET /api/psn/status` | none | 6 |
| `POST /api/psn/npsso` | none | 6 |
| `GET /api/psn/presence` | `psn_now_playing` tests | 7 |
| `GET /api/psn/library` | `psn_library` test | 3 |
| `GET /api/psn/store` | `psn_store_search` test | 7 |
| `GET /ws/video` | `test_h264.py`, `test_input_release.py` viewer test, `original video` and `falls back to photos` browser tests | 2 |
| `GET /ws` | `browser-release.test.cjs` | `test_input_release.py` and manual step 2 |

On a Windows PC linked to a PS5, use a safe menu. Hold a direction, switch
windows and check that scrolling stops. Repeat with an abrupt browser
close. Reconnect and check for neutral input. Stop a long directional press
with `POST /api/action/release` and immediately press the opposite direction.
Record the visible delay separately from the fake controller measurement.
