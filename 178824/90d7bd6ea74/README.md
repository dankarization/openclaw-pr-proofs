# #178824: an agent reads the answer to a task it sent

A real local Gateway with the built Control UI, two local A2A peers and a scripted model. Every message was typed in Chrome. All data is made up.

Tested commit: [`90d7bd6ea74`](https://github.com/dankarization/openclaw/commit/90d7bd6ea746f59cce2b24ae8849e73c2c02b06b).

[Recording](send-read.mp4). It is not cut, so the 35-second wait is shown in full.

![The agent sends a task, sees that it is still working, then reads the answer](orders-answer.png)

| Step | What happened |
|---|---|
| Send a task to the current peer | The peer got one `SendMessage`. The result has a random read ID |
| Read it at once | "Still working", one `GetTask` |
| Read it again | The answer, one `GetTask`. The task was not sent again |
| Another chat tries to read it with the peer's task ID | Refused. The peer got no request |
| Send to an older peer | The peer rejected `SendMessage`, then took one `message/send` |
| Read from the older peer | "Still working", then the answer through `tasks/get` |
| Read with `timeoutMs: 60000`. The peer sends headers at once and the body after 35 seconds | The answer |
| Another chat sends a message. The peer returns an error together with the task ID of the slow chat | The send fails |
| The slow chat reads that task again | Refused. The peer got no request |
| The same two steps, but the peer answers with HTTP 500 | The same result |
| A proxy answers for the peer with HTTP 502 and an HTML page that never ends | The send fails after 2 seconds without new data |
| Stop the Gateway, then send with `openclaw agent --local` | The peer got one `SendMessage`. The result has no read ID |

![A slow answer arrives, then the same task is refused after the peer reassigned it](slow-answer.png)

Screenshots: [failed sends](stalled-page.png), [after the HTTP 500](http-error.png). Every request the peers received is in [trace.json](trace.json). The script is [driver.mts](driver.mts).

Not shown here: a live model, a remote peer and an upgrade from a released version.

Windows 11, Node 24.19.0.
