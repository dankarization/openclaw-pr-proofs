# #178824: an agent reads the answer to a task it sent

A real local Gateway with the built Control UI, two local A2A peers and a scripted model. Every message was typed in Chrome. All data is made up.

Tested commit: [`d83cd3b3eed`](https://github.com/dankarization/openclaw/commit/d83cd3b3eedf760686724a80e2a90ee398ee3d4f).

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

Not shown here: a live model, a remote peer and an upgrade from a released version.

Windows 11, Node 24.19.0.
