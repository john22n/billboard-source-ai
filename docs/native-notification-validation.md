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

Check the Notification Center launch agent before launching Chrome:

```sh
launchctl print-disabled gui/$(id -u) | grep notificationcenter
launchctl print gui/$(id -u)/com.apple.notificationcenterui.agent
```

Some satellite images disable `com.apple.notificationcenterui.agent`. Opening NotificationCenter.app manually does not register its launch-agent service: Chrome can emit `show` and `usernoted` can log presentation without any visible banner. On a disposable test satellite only, enable and bootstrap the missing service, then verify it is running:

```sh
launchctl enable gui/$(id -u)/com.apple.notificationcenterui.agent
launchctl bootstrap gui/$(id -u) /System/Library/LaunchAgents/com.apple.notificationcenterui.plist
launchctl kickstart gui/$(id -u)/com.apple.notificationcenterui.agent
launchctl print gui/$(id -u)/com.apple.notificationcenterui.agent
```

Bootstrap only when the service is missing; do not alter a user's own Mac preferences. Use a new control title after correcting the setup.

Launch ordinary installed Google Chrome with a dedicated profile, not `chromium.launch()` or Playwright Test's browser. Playwright launch defaults change background scheduling. Example Mac command:

```sh
xattr -dr com.apple.quarantine '/Applications/Google Chrome.app'
open -na 'Google Chrome' --args --remote-debugging-port=9333 --user-data-dir="$HOME/native-notification-chrome" about:blank
open /System/Library/CoreServices/NotificationCenter.app
node scripts/native-notifications.mjs prepare
```

`prepare` installs a synthetic session, persists browser-site notification permission through Chrome's English-language site settings, instruments the real EventSource and Notification classes without replacing their delivery, waits for SSE, opens a blank foreground tab, verifies the app is hidden, and disconnects Playwright. CDP's temporary `grantPermissions` is unsuitable because it resets on disconnect. The harness refuses an existing local app tab. This does not test the browser permission dialog; ordinary E2E covers onboarding.

Before measuring, verify these OS settings explicitly:

- Chrome notifications enabled, banner delivery enabled, and Focus state recorded. Some Chrome builds appear twice in macOS notification settings; check both `com.google.Chrome` and `com.google.Chrome.framework.AlertNotificationService` entries.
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

Each sample records `requestedTitle` separately from the actual Accessibility text values in `observedTitles`. The report requires an exact title match, not a substring in a window dump. Legacy samples containing only `title` and `visible` cannot establish identity and must be recaptured; they no longer count as visible-banner evidence. A matching Accessibility value still requires inspection of its screenshot, with Notification Center closed.

## Sustained-hidden measurement

1. After the control, leave the same app document hidden for at least ten minutes and at least two completed SSE rotations. Do not drive or evaluate the browser during the waiting/arrival interval, including calling `state`; timers or streams must run on their own. OS-only capture is permitted.
2. Start the native watcher before inserting a new unique fixture. Save the seed's insertion timestamp. If recording, start capture before arrival and confirm it is producing frames. Do not open Notification Center.
3. After observation ends, run `state` and `report`. Compare `started` with `start.json` to rule out reloads. Inspect the lifecycle events for continuous hidden state, rotations before insertion, and no intervening focus, thaw, or navigation. Reconnects should establish silent baselines; they do not justify replay alerts.
4. Record separately: number/timestamp of browser requests, native `show` events, first title-matched OS-window sample, and inspected visible banner capture. Require exactly one request for the new lead and no replay requests for old leads. `report` keeps these evidence levels separate; it does not certify sustained timing or visibility continuity for you.
5. For click-through, start recording before the click, use the real pointer, verify the synthetic `nativeClick` destination, and read the disposable database to confirm the notification remains uncleared. State whether the click came from an automatic banner or Notification Center history.

Scratch logs/captures are under `.amp/in/orb-backup/native-notifications/` on the Mac. Copy inspected, synthetic-only evidence into `.amp/in/artifacts/` for review. Record the commit, Chrome/macOS versions, settings, hidden duration, rotations, and limits alongside the result. Browser `show`, icon delivery into `usernoted`, history visibility, and an automatic popup are distinct observations. Local cross-machine timestamps are samples, not vendor latency guarantees.

## Diagnose native click-through independently

A visible notification does not prove click-through. Require a real pointer click, a trusted JavaScript `click` event, the expected destination tab, and an unchanged notification acknowledgment. Record whether the clicked notification was an automatic banner or a history entry. Do not count a dispatched DOM event or a mocked Notification as native-click evidence.

If macOS records a click but JavaScript receives none, compare with a plain `new Notification()` on a script-free, same-origin page (for example, the local favicon image document). Wait for that document to finish loading before creating the notification; an initial `about:blank` document is not a valid control. Retain the Notification object, listen for `show`, `click`, `close`, and `error`, and use the same native pointer procedure. This control must not run the inbox, subclass Notification, or invoke the application's click handler. Check both the browser event log and the destination URL.

Use `/usr/bin/log` to correlate NotificationCenter's `notification clicked`, usernoted's contents response, and Chrome's receipt of that response. Those OS records still do not prove that Chrome delivered a JavaScript event. A failing plain control blocks native-click acceptance; it does not justify changing inbox recovery or adding a service worker. Compare another ordinary browser/profile or supported Mac environment before attributing the failure to application code. Verify that the comparison environment has a working display and native capture first.

On 2026-11-30, local Chrome 156.0.8078.80 on macOS 27.2 reproduced the missing JavaScript click with both an unwrapped notification in the app and a plain notification in an image document. The isolated control recorded a trusted `show`, no `click`, and no destination tab after a native pointer click. A `requireInteraction` control also failed; it is not a verified workaround. The macOS 26.3.1 / Chrome 145.0.7632.160 comparison could not capture a display or complete Accessibility queries and supplies no click verdict. Native click-through remains unresolved; the earlier sustained-background presentation result does not close this gate.

## Cleanup and acceptance boundaries

Stop the supervised app with `amp orb service stop native-notifications`, confirm ports 3100/54329 are closed, quit the dedicated Chrome instance, and stop the satellite. Do not remove shared callbacks or secrets as part of this local test.

The harness checks open-tab delivery; it adds no worker, Web Push, or closed-app alerts. Frozen tabs cannot execute code. Silent reconnect/reopen recovery remains covered by regression tests. A passing local case does not close deployed SSE, Cloud SQL capacity, vendor retry/discovery, or universal 60-second delivery gates.
