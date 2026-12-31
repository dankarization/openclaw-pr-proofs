# #236603: one workspace copy for a redelivered attachment

## Telegram, big files

A real packaged Gateway on Linux, installed with npm, with a local stand-in for the Telegram Bot API and a scripted model. The agent's file tools are limited to its workspace; the check of the big files runs a shell command there. All data is made up.

| | Build | Output |
|---|---|---|
| Before | npm release 2026.12.23 | [release-2026.12.23.txt](release-2026.12.23.txt) |
| After | package built from [`d67501d9b60`](https://github.com/dankarization/openclaw/commit/d67501d9b60eb2262bba312198ad7ed7faf10abd) | [fixed.txt](fixed.txt) |

| Case | Workspace copies after each delivery, before | After |
|---|---|---|
| A 120 MB document. Four deliveries fail, the fifth works | 1, 2, 3, 4, 5 (629 MB) | 1, 1, 1, 1, 1 (126 MB) |
| The same, but the marker file is removed from the first copy after the first failure | 1, 2, 3, 4 (503 MB) | 1, 2, 2, 2 (252 MB) |
| The same, but after the first failure the first copy is deleted and its directory becomes read-only | 1, 1, 2, 3 (377 MB) | 1, 1, 1, 1 (126 MB) |
| The same, but the first copy is edited after the first failure and deleted after the second | 1, 2, 2, 3 (377 MB) | 1, 2, 1, 1 (126 MB). The replacement keeps its path |
| The same, but the first copy stays intact and it and its directory become read-only | 1, 2, 3, 4 (503 MB) | 1, 2, 2, 2 (252 MB). The agent gets the editable copy |
| Two messages with identical `notes.txt`. The agent edits the second one | Separate files, the first is unchanged | Separate files, the first is unchanged |

In every case the model read or edited the staged file with a real tool call. For the big files its answer contains the first line and the size, and the checksum matches the upload.

How the failure was made: while it was on, a SQLite trigger in the temporary agent database rejected the write that accepts the turn. OpenClaw then kept the Telegram update and delivered it again after 1, 2, 4 and 8 seconds. OpenClaw itself was not changed. An error from the model does not cause a redelivery, because the turn has been accepted by then. The script checks this too.

Each delivery still downloads the file again into the media store, before and after this change.

Full traces: [fixed.json](fixed.json), [release-2026.12.23.json](release-2026.12.23.json). Script: [redelivery.mjs](redelivery.mjs).

## Signal group and sandbox

The same kind of Gateway with a local stand-in for the signal-cli daemon. The agent runs in a Docker sandbox. Ann and Bob are two members of one group.

| Case | Release 2026.12.23 | Earlier commit `92d689e46b7` | This commit |
|---|---|---|---|
| Ann and Bob send the same photo with the same message timestamp | Separate copies | **Bob got Ann's file** | Separate copies |
| Ann sends two pictures. The first delivery fails, the second works | 2 files, then 4 | 2, then 2 | 2, then 2 |
| The agent opens the second picture with `view_image` as `file_upload` | Not found | **Not found** | Returns the second picture (64x32, same checksum) |
| Bob then sends the same two pictures with Ann's timestamp | 2 new copies | **0 new copies** | 2 new copies, Ann's are unchanged |

Output: [release](signal-release-2026.12.23.txt), [earlier commit](signal-previous-92d689e46b7.txt), [this commit](signal-fixed.txt). Traces are next to them. Script: [signal-sandbox.mjs](signal-sandbox.mjs).

The Gateway restarts between Ann's and Bob's messages, because its duplicate filter lives in memory and would drop Bob's message.

Bob's turn does not reach the model on any of the three builds. OpenClaw answers "couldn't finish this reply", because it treats the same message ID in one conversation as one input, whoever sent it. This PR does not touch that check, so the table compares the files on disk.

Here the delivery failed because the script added a trigger to the temporary agent database, which OpenClaw's own schema check refused. Removing it let the next delivery pass.

Linux 7.0, Node 24.22.1.
