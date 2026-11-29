# Native Chrome/macOS notification validation

Use the maintained harness below for local platform checks. It reuses the Playwright disposable PostgreSQL setup and credential-stripped Next environment; it never calls Nutshell or a deployed preview. Keep preview/vendor latency evidence separate. Native checks are manual, not part of headless CI.

## Start the disposable app in the orb

Run `.agents/setup` first. PostgreSQL 18 tools must be on PATH in a new login shell. Ports 3100 and 54329 must be unused; do not run Playwright E2E concurrently. Start the foreground harness through the orb supervisor:

```sh
amp orb service start native-notifications --command 'pnpm exec tsx scripts/native-notifications-local.ts serve' --port 3100
```

The harness creates a fresh disposable database under `.amp/in/orb-backup/`. Normal exit removes it; group termination by the supervisor can leave its scratch directory behind, but the database process must stop. Seeds only use the fixed local database and synthetic recipient. Do not change its URLs or point it at shared data. Capture command output under `.amp/in/orb-backup/`.

## Prepare Chrome on a Mac satellite

Start a Mac satellite forwarding port 3100 from the orb. Use Node 22 or newer and the repository's pinned Playwright version. Run commands from the mirrored repository. If full repository dependencies are unavailable, copy `scripts/native-notifications.mjs` into a Mac-only harness directory and install `playwright@1.63.0` there; `state`, `watch`, and `report` only need Node. Keep the script unchanged.

Launch ordinary installed Google Chrome with a dedicated profile, not `chromium.launch()` or Playwright Test's browser. Playwright launch defaults change background scheduling. Example Mac command:

```sh
xattr -dr com.apple.quarantine '/Applications/Google Chrome.app'
open -na 'Google Chrome' --args --remote-debugging-port=9333 --user-data-dir="$HOME/native-notification-chrome" about:blank
open /System/Library/CoreServices/NotificationCenter.app
node scripts/native-notifications.mjs prepare
```

`prepare` installs a synthetic session, persists browser-site notification permission through Chrome's English-language site settings, instruments the real EventSource and Notification classes without replacing their delivery, waits for SSE, opens a blank foreground tab, verifies the app is hidden, and disconnects Playwright. CDP's temporary `grantPermissions` is unsuitable because it resets on disconnect. The harness refuses an existing local app tab. This does not test the browser permission dialog; ordinary E2E covers onboarding.

Before measuring, verify these OS settings explicitly:

- Chrome notifications enabled, banner delivery enabled, and Focus state recorded. Some Chrome builds appear twice in macOS notification settings; check both entries.
- Screen Recording and Accessibility access granted to the capture/automation process. A failed native-window query must fail the probe, not count as an absent banner.
- If recording or sharing the screen, allow notifications during mirroring/sharing on this disposable Mac and read back the selected setting after the animation. Record the setting with a screenshot. Do not change a user's suppression preferences to force a pass.
- Notification Center is closed. A visible history entry is not an automatic banner.

Run a fresh-background control before the sustained case. On the Mac, start `watch` with a unique title; while it samples, insert the matching fixture from the orb:

```sh
# Mac (samples native windows/screens for approximately 30 seconds):
node scripts/native-notifications.mjs watch 'AMP MAC TEST — control-20261129'
# Orb, while the watcher runs:
pnpm exec tsx scripts/native-notifications-local.ts seed 99301 control-20261129
# Mac, after observation:
node scripts/native-notifications.mjs state
node scripts/native-notifications.mjs report 'AMP MAC TEST — control-20261129'
```

Inspect a matching screenshot. A `show` event without a visible banner fails the presentation control. Diagnose OS settings before interpreting an app failure. Archive each case's output directory before the next case; filenames are reused. Use new fixture IDs/titles so deduplication and old banners cannot masquerade as new delivery.

## Sustained-hidden measurement

1. After the control, leave the same app document hidden for at least ten minutes and at least two completed SSE rotations. Do not drive or evaluate the browser during the waiting/arrival interval, including calling `state`; timers or streams must run on their own. OS-only capture is permitted.
2. Start the native watcher before inserting a new unique fixture. Save the seed's insertion timestamp. If recording, start capture before arrival and confirm it is producing frames. Do not open Notification Center.
3. After observation ends, run `state` and `report`. Compare `started` with `start.json` to rule out reloads. Inspect the lifecycle events for continuous hidden state, rotations before insertion, and no intervening focus, thaw, or navigation. Reconnects should establish silent baselines; they do not justify replay alerts.
4. Record separately: number/timestamp of browser requests, native `show` events, first title-matched OS-window sample, and inspected visible banner capture. Require exactly one request for the new lead and no replay requests for old leads. `report` keeps these evidence levels separate; it does not certify sustained timing or visibility continuity for you.
5. For click-through, start recording before the click, use the real pointer, verify the synthetic `nativeClick` destination, and read the disposable database to confirm the notification remains uncleared. State whether the click came from an automatic banner or Notification Center history.

Scratch logs/captures are under `.amp/in/orb-backup/native-notifications/` on the Mac. Copy inspected, synthetic-only evidence into `.amp/in/artifacts/` for review. Record the commit, Chrome/macOS versions, settings, hidden duration, rotations, and limits alongside the result. Browser `show`, icon delivery into `usernoted`, history visibility, and an automatic popup are distinct observations. Local cross-machine timestamps are samples, not vendor latency guarantees.

## Cleanup and acceptance boundaries

Stop the supervised app with `amp orb service stop native-notifications`, confirm ports 3100/54329 are closed, quit the dedicated Chrome instance, and stop the satellite. Do not remove shared callbacks or secrets as part of this local test.

The harness checks open-tab delivery; it adds no worker, Web Push, or closed-app alerts. Frozen tabs cannot execute code. Silent reconnect/reopen recovery remains covered by regression tests. A passing local case does not close deployed SSE, Cloud SQL capacity, vendor retry/discovery, or universal 60-second delivery gates.
