---
name: desktop-control
description: Observe and operate native desktop applications through Zen AI's desktop tools.
---

- Prefer shell and file tools for command-line, file and SSH operations. Use the built-in `mcp__browser_*` for ordinary web tasks, including research, forms, and sign-in to web admin or NAS panels.
- Use `mcp__desktop_*` for native apps. Use it for an already-open external browser window (such as Chrome or Edge) only when the user explicitly asks to control that window. Never use desktop tools on Zen AI windows, including approval dialogs or the built-in browser, even when it is popped out.
- Call desktop tools directly, outside `execute`. For display resolution, call `mcp__desktop__get_screen_size` with `{}`.
- Find the app and window, then call `get_window_state`. Ground actions in an `element_token` from that snapshot. Refresh the snapshot if a token goes stale.
- Use `run_steps` for a known sequence of window-scoped actions. Keep `delivery_mode` set to `background` and verify the expected change with `verify_state` before continuing.
- On `background_unavailable`, try an accessibility element, a window-scoped keyboard action, or a native menu. If those routes cannot complete the action, explain the blocker and ask the user to take over or approve bringing the window forward. Never enable automatic foreground fallback.
- On `background_uipi_blocked`, ask the user to complete the action in the administrator window and verify the result before continuing. Repeating the same call cannot change Windows integrity levels.
