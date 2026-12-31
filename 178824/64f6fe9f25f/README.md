# #178824: an agent reads the answer to a task it sent

A real local Gateway with the built Control UI, two local A2A peers and a scripted model. Every message was typed in Chrome. All data is made up.

Tested commit: [`64f6fe9f25f`](https://github.com/dankarization/openclaw/commit/64f6fe9f25f543f56bd563dea2a4d6d19ff66646).

[Recording](send-read.mp4). It is not cut, so the 35-second wait is shown in full.

![The agent sends a task, sees that it is still working, then reads the answer](orders-answer.png)

| Step | What happened |
|---|---|
| Send a task to the current peer. It uses non-ASCII task IDs and refuses reads that don't declare A2A 1.0 | The peer got one `SendMessage`. The result has a random read ID |
| Read it at once | "Still working", one `GetTask` with `A2A-Version: 1.0` |
| Read it again | The answer, one `GetTask`. The task was not sent again |
| Another chat tries to read it with the peer's task ID | Refused. The peer got no request |
| The same chat tries the read ID of the first chat | Refused. The peer got no request |
| A new chat sends a task and reads it | "Still working" |
| That chat is reset and reads again with the same read ID | Refused. The peer got no request |
| A small local plugin clears the text of a send in its `message_sending` hook | Nothing is sent. The peer got no request |
| A chat sends a voice recording without text | Refused locally. The peer got no request |
| The same chat sends one with a caption and reads the answer | The peer got only the caption. The read works |
| A new chat sends a task and reads it | "Still working" |
| The peer drops the connection of another chat's send without an answer | The send fails |
| The new chat reads its task again | Refused, because the peer may have accepted that send. The peer got no request |
| A chat sends a short text with a table | The peer got the text and every cell of the table. The result has a read ID, and the read works |
| A new chat sends a task and reads it | "Still working" |
| Another chat sends a message. The peer sends HTTP 200 at once, and five seconds later its body names the new chat's task | The send succeeds without a read ID |
| The new chat reads its task during those five seconds | The read waits for the body, then it is refused. The peer got no read request |
| Send to an older peer | The peer rejected `SendMessage`, then took one `message/send` |
| Read from the older peer | "Still working", then the answer through `tasks/get` |
| Read with `timeoutMs: 60000`. The peer sends headers at once and the body after 35 seconds | The answer |
| Another chat sends a message. The peer returns an error together with the task ID of the slow chat | The send fails |
| The slow chat reads that task again | Refused. The peer got no request |
| A new chat sends a task and reads it | "Still working" |
| Another chat sends a message. The peer answers with HTTP 500 at once, and a second later its body names the new chat's task | The send fails |
| The new chat reads its task again | Refused. The peer got no request |
| Another new chat sends a task and reads it | "Still working" |
| A proxy answers a different chat's send with HTTP 502 and an HTML page that never ends | The send fails at once |
| The new chat reads its task with `timeoutMs: 2000` | It ends after 2 seconds with "Retry the same read; do not resend the task". The peer got no request |
| The Gateway gives up on the page after 30 seconds. The new chat reads again | Refused, because the unread answer may have named this task. The peer got no request |
| Stop the Gateway, then send with `openclaw agent --local` | The peer got one `SendMessage`. The result has no read ID |

![A slow answer arrives, then the same task is refused after the peer reassigned it](slow-answer.png)

Screenshots: [the read refused after a reset](renewed.png), [the failed sends](stalled-page.png), [the read refused after HTTP 500](reused.png), [reads during and after the unfinished page](cut.png), [the send with a table](table.png), [the read that waited for a late body](late.png), [the read refused after a dropped connection](dropped.png). Every request the peers received is in [trace.json](trace.json). The script is [driver.mts](driver.mts).

The trace has a second model answer for the chat with the most messages, about 31 seconds after the last one. OpenClaw makes that background call by itself. It also happened in a run without any failed send, and it sent nothing to a peer.

## Operator calls through the Gateway

`openclaw gateway call message.action` with `action: "read"`, the least privileged scope for that method (`operator.write`), and the agent ID, session key and session ID copied from the first chat. It ran with the peer's task ID and with the real read ID, once as a delegated read and once with `conversationReadOrigin: "direct-operator"`. All four calls ended with "A2A task read requires the readId from a send in this session". None returned task content, and the peer got no request. See "operator call" in [trace.json](trace.json).

**A send by the same operator.** `action: "send"` with the same copied agent ID, session key and session ID. The peer got one `SendMessage`. The result has the task ID but no read ID. The first chat then tried to read that task and was refused, and the peer got no request.

**Reads while the peer is busy.** Another chat sent a message, and the peer held its answer. In that time the operator called `read` with the first chat's read ID and a limit of two seconds, and another chat tried the same read ID. Both got the refusal above, not "Retry the same read", and the peer still held the answer (`peerStillHolds` in the trace). Then the peer answered, and that send got its read ID.

## A task that moves while it is being read

The chat "Moved task" sent a task and read it once. On the next read the peer held its answer. Then the peer accepted a message from another chat under the same task ID, and answered the held read with "Private report of the other chat." The read was refused. The reading chat's history doesn't contain that report ("the reading chat after its refusal" in [trace.json](trace.json)).

## Audit log

The recording ran with `logging.audit.messages: "all"`. At the end the script read the kind of every finished send from its database ("audit log of the sends" in [trace.json](trace.json)). Plain texts and the send with a table are `text`, the captioned recording is `media`, and the message that a plugin cleared is `suppressed`.

## Upgrade with queued recordings

Separate runs on the same commit, without the Control UI. A real Gateway from the npm package `openclaw@2026.12.24` got two voice recordings for the same peer, one with a caption and one without. It was killed after both were in its delivery queue and before either was sent. Then this build started on the same state directory. For comparison, the same was done with v2026.12.24 started again instead.

| After the restart | This PR | v2026.12.24 again |
|---|---|---|
| Requests the peer got | One `SendMessage` with the caption | Same |
| Audit entry of the caption | `sent`, kind `media`, one result | Same |
| Conversation record | One message with only the text of the caption | Same |
| Recording without a caption | No request. Core reports "no text fallback is available" and keeps it for a retry | Same |

- Traces with the queue entries, every peer request, the audit events and the conversation records: [this PR](upgrade/pr-caption-first.json), [v2026.12.24 again](upgrade/old-caption-first.json).
- Gateway logs, without IDs: [this PR](upgrade/pr-caption-first.log), [v2026.12.24 again](upgrade/old-caption-first.log). The first lines say "already being processed", because the killed Gateway's claim on the entries lasts one minute.
- Script: [upgrade.mts](upgrade/upgrade.mts). The installed old package has one added line that makes it wait after queueing. Without it, the kill would have to hit a very short gap. The old Gateway prepared and stored the entries itself.

Not shown here: a live model and a remote peer.

Windows 11, Node 24.19.0.
