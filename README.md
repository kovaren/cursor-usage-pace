# Grok Build Usage Pace

This extension shows whether you are ahead or behind on your Grok Build (formerly Cursor) quota compared to a linear burn rate.

[![Tooltip preview](images/tooltip.png)](images/tooltip.png)

Grok Build's own dashboard shows you *what* you have used (e.g. "Cursor Models 12%, Other Models 38%"). It does not tell you whether that is a lot or a little for the date. This extension does that math for you.

> **Built for monthly plans.** The extension measures your usage against the monthly billing cycle, which matches the older Pro, Pro+, Ultra and Teams plans. The newer plans (Plus, Premium, Super, Ultra and new Teams seats) refresh their usage weekly and aren't supported yet, so the pace shown for them may be wrong.

## Features

### Status bar
The status bar shows usage pace for **Cursor** (Cursor Models: Grok and Composer) and **Other** (Other Models: Claude, GPT, Gemini and others). Each figure compares quota use so far with what you'd expect at this date if that quota were depleted evenly across the billing window.

[![Status bar preview](images/statusbar.png)](images/statusbar.png)

**`↑N%`** means you have burned **N** percent **more** tokens compared to a linear burn. At this rate you'll spend all tokens before the end of the billing month.

**`↓N%`** means you have burned **N** percent **less** tokens compared to a linear burn. At this rate you'll have unused tokens left by the end of the billing month.


| Status                     | Meaning                                     |
| -------------------------- | ------------------------------------------- |
| `Cursor ↑18% • Other ↑12%` | Burning too fast                            |
| `Cursor ↓2% • Other ↓1%`   | Comfortably below expected burn rate        |
| `Cursor ↓57% • Other ↓32%` | Heavily under-using, a lot of headroom left |

### Detailed view
Hover the status bar item for a full breakdown in a tooltip. Clicking the bar or "Refresh" in the tooltip triggers a manual refresh.

## Pace math

```
elapsed   = clamp(now - cycleStart, 0, cycleLen)
expected% = elapsed / cycleLen * 100
pace     = actual% - expected%      // negative = under-using, positive = over-using
```

## Settings

| Setting                                  | Default    | What it does                                                       |
| ---------------------------------------- | ---------- | ------------------------------------------------------------------ |
| `cursorUsagePace.refreshIntervalMinutes` | `10`       | How often to refresh. Min 1, max 360.                              |
| `cursorUsagePace.show`                   | `auto+api` | What to render: `auto+api` (both), `auto` (Cursor Models), `api` (Other Models), or `total`. |
| `cursorUsagePace.stateDbPath`            | `""`       | Override the auto-detected SQLite path. Tilde expansion supported. |


## Commands

- **Grok Build Usage Pace: Refresh now** — manual refresh (also bound to clicking the status bar item).
- **Grok Build Usage Pace: Open Grok Build dashboard** — opens `cursor.com/dashboard` in your browser.
- **Grok Build Usage Pace: Show logs** — opens the output channel with the last response summary, last error, and timing info.

## Privacy & safety

- **No telemetry.** No third-party hosts. The only network destination is `cursor.com`.
- **No credential UI.** The extension does not ask you for your password or session cookie, only reads what Grok Build itself wrote to your local disk.
- **Encrypted tokens (Cursor 3.27+).** Newer Grok Build versions encrypt the stored access token. The extension decrypts it with the key Grok Build itself uses, which it gets from the operating system:
  - **Windows:** from Grok Build's `Local State` file, unlocked with your Windows account (DPAPI). No prompt.
  - **macOS:** from the Keychain item "Cursor Safe Storage". macOS asks once per window whether to allow access. Your password goes to macOS, never to the extension. Prefer **Allow** over **Always Allow**: "Always Allow" lets any program that uses the `security` command read Grok Build's key without asking.
  - **Linux:** from the Secret Service keyring (via `secret-tool`), or Grok Build's built-in key when no keyring is in use. Usually no prompt.

  The key is kept in memory only, for the current window, and is never written to disk or to the logs.
- **Tokens and cookies stay off the logs.** The logs channel avoids printing access tokens, JWT material, or `WorkosCursorSessionToken` values.
- **Cache.** The last successful usage summary is stored in `context.globalState` (Grok Build's normal extension-storage area) so the bar can still show a value when offline. Only the normalized fields shown above are cached — the raw API response is not.
- **No write access to the Grok Build database.** The DB is opened read-only; we don't fight Grok Build's writer.

## Caveats

- `cursor.com/api/usage-summary` is **not a documented public API**. If Grok Build changes the schema or the endpoint, this extension will surface a "couldn't refresh" status until it's updated. The parser is deliberately permissive (multiple field-name variants, percentage normalization) but it can't cover every future change.
- Grok Build exposes **no first-party extension API for usage data** as of this writing — the documented `vscode.cursor` namespace covers MCP and plugin registration only. Reading the local SQLite is the same approach used by other community extensions (e.g. `numanaral/cursor-usage-stats`, `Dwtexe/cursor-stats`, `lixwen/cursor-usage-monitor`).
- The extension reads Grok Build's local SQLite database through a bundled `sqlite3` CLI on supported desktop platforms, falling back to a system `sqlite3` when no bundled binary matches the host.
- Grok Build's token encryption is **not documented** either. If Grok Build changes how it stores or encrypts the token, the extension shows an error until it's updated.

## Troubleshooting

- **Tooltip says "Sign in to Grok Build"** — sign in to Grok Build and click the bar to refresh.
- **Status bar shows "Grok Build Usage Pace" in warning color** — open *Grok Build Usage Pace: Show logs* to see the last error. Common causes: temporary 5xx, network down, schema drift on `usage-summary`.
- **Numbers look wrong** — compare to [cursor.com/dashboard](https://cursor.com/dashboard). The dashboard is the source of truth; this extension only reframes it.
- **macOS asks to allow access to "Cursor Safe Storage"** — expected on Cursor 3.27+: the extension needs Grok Build's key to decrypt the token (see [Privacy & safety](#privacy--safety)). Click **Allow**.
- **Logs show "Could not read "Cursor Safe Storage" from the macOS Keychain"** — the Keychain prompt was denied or dismissed. Reload the window (*Developer: Reload Window*) and click **Allow** when asked.
- **Logs show "Could not read Grok Build's password from the Secret Service keyring"** (Linux) — install `secret-tool` (package `libsecret-tools` on Debian/Ubuntu) and make sure your keyring is unlocked, then reload the window.
- **You clicked "Always Allow" and want to undo it** — open Keychain Access, find "Cursor Safe Storage", and remove `security` from the list on its *Access Control* tab.
- **Logs show "sqlite3 CLI failed: …"** — The bundled SQLite tool may be missing, blocked, or unsupported on your CPU/OS. Install SQLite separately and set the `CURSOR_USAGE_PACE_SQLITE3` environment variable to the full path of the `sqlite3` executable.

## License

MIT.