# #178824: an agent reads the answer to a task it sent

A real local Gateway with the built Control UI, two local A2A peers and a scripted model. Every message was typed in Chrome. All data is made up.

Tested commit: [`4f7af8626cb`](https://github.com/dankarization/openclaw/commit/4f7af8626cbf086beff0ce6679a1f19f93c13d60).

[Recording, 48 seconds](send-read-reset.mp4)

![The agent sends a task, sees that it is still working, then reads the answer](orders-answer.png)

| Step | What happened |
|---|---|
| Send a task to the current peer | The peer got one `SendMessage` |
| Read it at once | "Still working", one `GetTask` |
| Read it again | The answer, one `GetTask`. The task was not sent again |
| Read it from another chat | Refused. The peer got no request |
| Reset the chat and read again | Refused. The peer got no request |
| Send to an older peer | The peer rejected `SendMessage`, then took one `message/send` |
| Read from the older peer | "Still working", then the answer through `tasks/get` |

Screenshots: [another chat](other.png), [after the reset](after-reset.png), [older peer](old-peer.png). Every request the peers received is in [trace.json](trace.json). The script is [driver.mts](driver.mts).

Not shown here: a live model, a remote peer and an upgrade from a released version.

Windows 11, Node 24.19.0.
