# #236603: one workspace copy for a redelivered attachment

A real packaged Gateway on Linux, installed with npm, with a local stand-in for the Telegram Bot API and a scripted model. The agent can only use files in its workspace. All data is made up.

| | Build | Output |
|---|---|---|
| Before | npm release 2026.12.23 | [release-2026.12.23.txt](release-2026.12.23.txt) |
| After | package built from [`4706366fe97`](https://github.com/dankarization/openclaw/commit/4706366fe97a85d354c0f96bb7ef9ef3b6ab8b10) | [fixed.txt](fixed.txt) |

| Case | Workspace copies after each delivery, before | After |
|---|---|---|
| A 120 MB document. Four deliveries fail, the fifth works | 1, 2, 3, 4, 5 (629 MB) | 1, 1, 1, 1, 1 (126 MB) |
| The same, but the marker file is removed from the first copy after the first failure | 1, 2, 3, 4 (503 MB) | 1, 2, 2, 2 (252 MB) |
| Two messages with identical `notes.txt`. The agent edits the second one | Separate files, the first is unchanged | Separate files, the first is unchanged |

In every case the model read or edited the staged file with a real tool call. For the big files its answer contains the first line and the size, and the checksum matches the upload.

How the failure was made: while it was on, a SQLite trigger in the temporary agent database rejected the write that accepts the turn. OpenClaw then kept the Telegram update and delivered it again after 1, 2, 4 and 8 seconds. OpenClaw itself was not changed. An error from the model does not cause a redelivery, because the turn has been accepted by then. The script checks this too.

Each delivery still downloads the file again into the media store, before and after this change.

Full traces: [fixed.json](fixed.json), [release-2026.12.23.json](release-2026.12.23.json). Script: [redelivery.mjs](redelivery.mjs).

Linux 7.0, Node 24.22.1.
