# #230609: why a steered message is still waiting

A script used the built Control UI in Chrome with a real local Gateway and a scripted model. Each chat starts a real shell command that keeps running until the script releases it. All data is made up.

Tested commit: [`568fb87d72b`](https://github.com/dankarization/openclaw/commit/568fb87d72b2e6a1e52d8a931a0a52d698ea1754), which includes `main` at [`ded7d9f1d9a`](https://github.com/openclaw/openclaw/commit/ded7d9f1d9a8e6310ab4e837919786e3d2045278).

![A refused message on main and on this PR](refused.png)

| Scenario | Result | Recording |
|---|---|---|
| 3. Steer on a queued message | Waits for the command, as on `main` | [video](3-queue-row-steer.mp4) |
| 4. The Gateway accepts the Steer, its answer is lost | "Couldn't confirm" note until the message is delivered. Not sent again | [video](4-steer-reply-lost.mp4) |
| 6. The Gateway refuses the Steer | Explained under the message | [video](6-gateway-refusal.mp4) |
| 7. Texts for each refusal (answers written by the proxy) | Each message keeps its own reason | [video](7-refusal-texts.mp4) |
| 8. A message from another client | The Gateway refuses it as incompatible. The page explains that it stays queued | [video](8-other-sender.mp4) |
| 9. The connection drops before the Steer arrives | "Couldn't confirm" note | [video](9-steer-request-lost.mp4) |
| 12. The Gateway refuses the Steer, its answer is lost | After the reconnect the page shows the reason. Not sent again | [video](12-refusal-reply-lost.mp4) |
| 13. Stop after a steered message | The Gateway reports `target_ended`. The message then starts its own turn | [video](13-reply-stopped.mp4) |
| 15. A Steer that arrives after the message started | The Gateway answers `settled`. No note | [video](15-late-request.mp4) |
| 16. Three refused messages, the first is removed | The other two keep their notes until they are delivered | [video](16-three-refused-messages.mp4) |

In every scenario the model received each message once, and the page never repeated a steering request on its own.

- [The reason is still there after the reconnect](12-explanation-after-reconnect.png)
- [Two notes left after the first message is removed](16b-first-message-removed.png)

## How it was done

- A small proxy between the page and the Gateway logged every request. It cut the connection in 4, 9 and 12. In 6 it changed the session ID so that the Gateway itself refused. In 15 it held the request back. In 7 it wrote the answers. Everything else is the real Gateway.
- Requests, answers, the waiting message's state and the model's inputs are in [trace-a.json](trace-a.json) and [trace-b.json](trace-b.json). The script is [driver.mts](driver.mts).
- The `main` side was recorded earlier on [`27282674a0c`](https://github.com/openclaw/openclaw/commit/27282674a0ca05db471fdee910f3d03a5fd8cb2e): [comparison](https://github.com/dankarization/openclaw-pr-proofs/blob/ac14d77b1a934e8b4cc34f99787d6fe0341403b3/230609/eecf4592242/README.md).
- Windows 11, Node 24.19.0, Chrome.
