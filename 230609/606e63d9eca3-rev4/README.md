# #230609 — synthetic Control UI and Gateway proof

Tested PR head [`606e63d9eca369be9fc9e34a4735db3ec3ecfc06`](https://github.com/dankarization/openclaw/commit/606e63d9eca369be9fc9e34a4735db3ec3ecfc06), with staged checkout tree `4916b9730de6df5dc0dff1ac845b07e619e46687` over base `b5ddae01cbdd361ef1b08ecf04b6f45c4867c9b4` and no unstaged tracked changes. The local lean build log records that tree and commit; the Gateway entry and index matched its checksums. The built Control UI reported `qa-230609-r4-606e63d9eca3`. This was a local lean Gateway build with worker artifacts, not a full packaged-distribution or upgrade test.

The real Gateway and built Control UI ran on macOS using Node 24.24.0 and Playwright 1.66.0 in an isolated loopback fixture with a scripted model and synthetic state. A local proxy observed genuine Gateway traffic; for the explicitly identified lost-response case only, it intentionally dropped one real response. No Telegram or real account was used. Times below are UTC on 2026-12-27. [Sanitized trace](trace.json) retains synthetic markers and remaps all run, session, request, item and fingerprint values to per-trace aliases.

## Send now during a foreground command

A real foreground `sleep 90` was running when the UI submitted `QA2_CORRECTION_A`. Gateway history showed the correction pending. Clicking **Send now** sent `chat.steerNow` for that input without `retryQueued`; the Gateway returned `interrupted` at 01:55:03.112. The pending entry disappeared in a later history projection. The card showed **interrupted** after reload, and the first subsequent model request contained one user-item occurrence of the correction.

![Correction pending before Send now](send-now-before.png)
![Interrupted command after reload](send-now-reload.png)

## Retry of an input retained by the server

With the synthetic non-interruptible tool active, the UI sent corrections B and C. The real history projection showed C with `queued: true`. Clicking the queue's **Steer** action sent a real `chat.steerNow` with `retryQueued: true` and the same run identity as C; the Gateway returned `accepted`. A subsequent history projection still showed C pending, with the queue retry flag no longer set. The tool remained active; acceptance did not establish immediate delivery.

After reload, the UI still showed both corrections as steering. The local fixture released the tool at 01:56:54.040, approximately 70.9 seconds after it started. The first model request after release contained one user-item occurrence of each correction, and a later history projection no longer listed them as pending. Later model requests also contained the corrections in their full history; this does not independently prove end-to-end exactly-once consumption.

![Server-retained correction before retry](queued-retry-before.png)
![Corrections still steering after reload](queued-retry-reload.png)
![Corrections after tool release](after-nonint-release.png)

## Dropped response and control cards

During another foreground command, a single **Send now** request reached the Gateway and the Gateway returned `interrupted`; the local proxy recorded that response and deliberately did not deliver it to the UI. Within the subsequent observed window, including a UI reload, the proxy did not record another `chat.steerNow`. At the captured checkpoints the UI showed the interrupted card and correction; an unconfirmed warning was not visible. The trace did not record a `chat.history` request in that initial window, so this does not establish custody reconciliation on reconnect or cover a real Gateway refusal.

A synthetic normal-completion control displayed **Ran**. A separate command requested a two-second timeout and its card displayed **failed**, not interrupted, including after reload; the underlying failure reason was not independently verified.

![UI after the deliberately dropped response and reload](lost-reload.png)
![Normal completion and failed control after reload](controls-reload.png)

## Limits and shutdown

Busy, incompatible, target-ended/no-active-run, cancellation, unrelated-error preservation, an actual RPC refusal, external providers, saved-preference upgrade from the old version, and exactly-once delivery across later histories remain unverified. No claim is made that a missing queued action proves consumption or that acceptance means immediate delivery.

The initial UI-only initialization exited before any test message because its stdin was closed; a new isolated profile was used for the observed run. After all scenario checkpoints, the driver's normal close left its process alive, so that task-owned driver received SIGTERM to release its process group. The launcher therefore exited 143 during cleanup; this is not a passing test-run exit code. The recorded interactions occurred before shutdown. The guard sampled a peak of 2773 MiB; the task's processes and ports were gone and the shared lock became available.
