# #199557: a reset cancels notes that wait to be written

A built Gateway from [`ab493f9d23b`](https://github.com/dankarization/openclaw/commit/ab493f9d23b5718b8f8e106af0cd7d240e5bcf4e) ran on a loopback port with a scripted model. Two WebSocket clients used only public calls. All data is made up.

Each of the five rounds went like this:

1. A `chat.send` took the write turn of the chat and kept it.
2. Another client sent two `chat.inject` notes for the same chat. One had no new fields, and one had `sessionId` and `expectedLifecycleRevision` from `chat.history`. Both waited.
3. The first client called `sessions.reset`. It kept the session ID and changed the revision.
4. Both notes were answered 0.8 to 1 second **before** the write turn was given back, so the reset cancelled them while they waited.
5. After the reset, a note with the new revision was sent.

| Note | Answer, 5 of 5 rounds | Transcript rows | Chat events |
|---|---|---:|---:|
| Waiting, with `sessionId` and `expectedLifecycleRevision` | `INVALID_REQUEST`, `details.reason = "session-changed"` | 0 | 0 |
| Waiting, no new fields | `INVALID_REQUEST` with the plain abort text, no `details.reason` | 0 | 0 |
| Sent after the reset with the new revision | OK | 1 | 1 |

The full output with the times is in [trace.txt](trace.txt).

## The one thing that isn't natural

A note normally waits for its write turn for about a millisecond. I tried to hit that moment with 200 notes at once, a burst of 40 messages and a locked database, and never did. So [slow-writer.mjs](slow-writer.mjs) makes one write turn of this chat last longer. It is loaded with `node --import` and wraps the callback of `runExclusiveSessionStoreWrite` in memory. The files of the build are not changed, and the reset, the cancellation, the answers and the writes are the Gateway's own.

Script: [driver.mts](driver.mts). Windows 11, Node 24.19.0.
