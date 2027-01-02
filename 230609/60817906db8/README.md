# #230609: why a steered message is still waiting

A script used the built Control UI in Chrome with a real local Gateway and a scripted model. The script opens each reason with a click, as a user would. Each chat starts a real shell command that keeps running until the script releases it. All data is made up.

Tested commit: [`60817906db8`](https://github.com/dankarization/openclaw/commit/60817906db89f70dafe905ef12aad333ca320a95), which includes `main` at [`41a5c385de3`](https://github.com/openclaw/openclaw/commit/41a5c385de361aa32de6edd74f85fcb8465c053c).

![A refused message on main and on this PR](refused.png)

| Scenario | Result | Recording |
|---|---|---|
| 3. Steer on a queued message | Waits for the command, as on `main` | [video](3-queue-row-steer.mp4) |
| 4. The Gateway accepts the Steer, its answer is lost | "Not confirmed" note until the message is delivered. Not sent again | [video](4-steer-reply-lost.mp4) |
| 6. The Gateway refuses the Steer, the reason is opened, and a second Steer is refused too | The row says that it was refused, and a click shows why. After the second refusal the reason is closed again | [video](6-gateway-refusal.mp4) |
| 7. Texts for each refusal (answers written by the proxy) | Each message keeps its own reason | [video](7-refusal-texts.mp4) |
| 8. A message from another client | The Gateway refuses it as incompatible. The page explains that it stays queued | [video](8-other-sender.mp4) |
| 9. The connection drops before the Steer arrives | "Not confirmed" note | [video](9-steer-request-lost.mp4) |
| 12. The Gateway refuses the Steer, its answer is lost | After the reconnect the page shows the reason. Not sent again | [video](12-refusal-reply-lost.mp4) |
| 13. The Gateway accepts two Steers, then the reply is stopped | Both messages stay paused, because you requested a stop. Under "Paused" the row says "Couldn't steer", and the reason is that the reply ended first. A page opened later shows the same | [video](13-reply-stopped.mp4) |
| 15. A Steer that arrives after the message started | The Gateway answers `settled`. No note | [video](15-late-request.mp4) |
| 16. Three refused messages, the first is removed | The other two keep their notes until they are delivered | [video](16-three-refused-messages.mp4) |
| 17. The Gateway refuses the Steer on a 390-pixel screen, and the history reads after it fail | The full reason is readable, and the message is back in the queue with its remove button | [video](17-refusal-on-a-phone.mp4) |
| 18. The Gateway answers "queued" (incompatible), and the history reads after it fail | The reason is shown. Steer is not offered | [video](18-answered-while-history-fails.mp4) |
| 19. The Gateway is suspended with `gateway.suspend.prepare` and refuses the Steer. It resumes, and another window steers the same message | The first window says that the Gateway was restarting or suspended. After the second attempt it shows the new result. Each window sent one request | [video](19-gateway-is-being-replaced.mp4) |
| 21. Same as 19, but the message already had the result "incompatible", and the second attempt gets it again | The history can't tell the two attempts apart. The first window shows the refusal of its own request and, below it, the last recorded result | [video](21-same-result-again.mp4) |
| 22. A message with the result "incompatible" is steered again, and the connection drops before the request arrives | "Not confirmed" note with the last recorded result below it. Not sent again | [video](22-lost-request.mp4) |
| 23. A message with the result "incompatible" is steered again, the answer is lost, and the history read after the reconnect fails | "Not confirmed" note with the last recorded result below it, while history is unavailable. After a reload with working history the recorded result is shown. Not sent again | [video](23-answer-and-history-lost.mp4) |
| 24. A message with the result "incompatible" is steered again. The proxy answers "busy", and the history still has "incompatible" | The row keeps the fresh answer. The message is long, and its preview has two lines before and after the reason appears | [video](24-busy-after-an-older-result.mp4) |
| 25. The page's socket reports that it is closing right before the click | No request was sent. The row keeps Steer and remove, and the note says that the connection dropped before the message could be steered | [video](25-not-sent.mp4) |
| 26. A message that waits for background work, and its Steer is refused | The row keeps "Waiting for background work to finish" and shows "Couldn't steer" below it, also on a 390-pixel screen. The row grows from 42 to 48 pixels | [video](26-waits-for-background-work.mp4) |
| 27. The queue is paused by Stop, another reply starts, and the Steer of the paused message is refused | The row stays "Paused" and shows "Couldn't steer" below it, with the reason | [video](27-refused-while-paused.mp4) |
| 28. Same as 27, but the Gateway answers that the message stays queued (incompatible), and the history confirms it | The row stays "Paused" and shows "Couldn't steer" below it. The reason says that the message stays paused until you choose Resume. A page opened later shows the same. After the reply ends the message is still paused, and Resume delivers it | [video](28-answered-while-paused.mp4) |
| 29. The queue is paused by Stop, another reply starts, and the Gateway accepts the Steer of the paused message. Then the model fails, so that reply ends before it reads the message | While it waits, the row says "Steering…". Then history records `target_ended`, and the row says "Couldn't steer" below "Paused" and that the message stays paused until you choose Resume. A page opened later shows the same. Resume delivers the message once | [video](29-reply-ends-while-paused.mp4) |
| 20. Layout shift at 400, 820 and 1280 pixels with two waiting messages and 150 older ones | See below | [video](20-layout-shift.mp4) |

The model received every delivered message once. In 13 and 27 they stay paused, and in 7 and 16 the script removes some. The page never repeated a steering request on its own.

- [The reason is still there after the reconnect](12-explanation-after-reconnect.png)
- [The queue after Stop](13b-paused-by-stop.png) and [on a page opened later](13c-new-page.png)
- [A paused message while another reply runs](27a-paused-while-another-reply-runs.png) and [after its Steer was refused](27b-refused-on-a-paused-row.png)
- [A paused message with a recorded result, after the history confirmed it](28-answered-while-paused.png) and [on a page opened later](28b-reopened.png)
- [A paused message whose steer waits for the reply](29a-steer-waits.png), [after that reply ended](29b-reply-ended.png) and [on a page opened later](29c-reopened.png)
- [A message that waits for background work](26a-waits-for-background-work.png), [after the refusal](26b-refused-closed.png), [with the reason opened](26c-refused-opened.png) and [on a narrow screen](26d-refused-on-a-phone.png)
- [The reason without a Steer button while history fails](18-answered-while-history-fails.png)
- [Refused by a suspended Gateway](19a-gateway-is-being-replaced.png), then [the newer result in the same window](19b-newer-outcome-in-the-first-window.png)
- [The same result again, seen from the first window](21b-same-result-from-another-window.png)
- [A lost request after an older result](22-lost-request-after-an-older-result.png)
- [The answer and the history are both lost](23-answer-and-history-lost.png)
- [Both reasons at 400 pixels after returning from Usage](20-400-back.png), then [opened](20-400-opened.png)
- [The row on a narrow screen](17-refusal-on-a-phone.png), then [with the reason opened](17b-reason-opened.png)
- [The text for "busy"](7-busy.png) and [for "no active reply"](7-no_active_run.png), both from answers written by the proxy
- [A long message before the refusal](24a-long-message-before.png) and [with the closed reason](24b-long-message-with-a-reason.png), then [the fresh "busy" answer while the history still has the older result](24c-busy-after-an-older-result.png)
- [A click that never left the browser](25-not-sent.png)
- [Two notes left after the first message is removed](16b-first-message-removed.png)

## Layout shift

A `PerformanceObserver` for `layout-shift` ran from the start of each page load. The table has the sum of all entries, also those right after a click. `main` is [`ded7d9f1d9a`](https://github.com/openclaw/openclaw/commit/ded7d9f1d9a8e6310ab4e837919786e3d2045278), built and measured the same way a day earlier. The PR build has newer `main` in it.

| Step | Build | 400 px | 820 px | 1280 px |
|---|---|---|---|---|
| Load the chat | `main` | 0.0166 | 0.0217 | 0.0138 |
| | this PR | 0.0166 | 0.0205 | 0.0133 |
| The reason appears after a click on Steer | `main` (no reason) | 0.0005 | 0.0003 | 0.0001 |
| | this PR | 0.0007 | 0.0003 | 0.0002 |
| Leave for Usage | `main` | 0.0188 | 0.0644 | 0 |
| | this PR | 0 | 0.0644 | 0 |
| Return to the chat | `main` | 0.0021 | 0.0010 | 0 |
| | this PR | 0.0026 | 0.0013 | 0 |
| Open both reasons with a click | this PR | 0.0216 | 0.0143 | 0.0075 |

- **The reason adds no shift.** It takes the place of the "Queued" label. The preview of the message has the same limit of two lines as before.
- **What is left on load** comes from `div.chat-footer`, the block with the queue and the message box. It grows by the rows themselves when the history arrives. `main` has the same entry.
- **Opening a reason** makes the row taller. That is a direct answer to a click, and its entries have `hadRecentInput: true`.
- **Leave.** These entries come from the Usage page, not from the chat. The value at 400 pixels depends on how its loading cards arrive and changes between runs.
- **Return.** The Steer buttons disappear for a moment until the page knows again that a reply is running. `main` has the same entries.
- At every width, all Steer and remove buttons were inside the window and not covered.

Every entry with its elements and positions is in [trace-a.json](trace-a.json) and [trace-main-layout-shift.json](trace-main-layout-shift.json), under "layout shifts".

## How it was done

- A small proxy between the page and the Gateway logged every request. It cut the connection in 4, 9, 12, 22 and 23. In 6 it changed the session ID so that the Gateway itself refused. In 15 it held the request back. In 25 the script made `WebSocket.readyState` report `CLOSING` in the page, so the page's own client refused to send. In 7 it wrote the answers, and in 24 the "busy" one. In 17 and 27 it changed the session ID as in 6. In 17, 18 and 23 it failed the history reads. Right after a reconnect the page gets the history with `sessions.messages.subscribe`, so in 23 the proxy failed that. The trace has both failed reads before the picture was taken. In 20 it changed the session ID for the second message. In 26 it marked the queue as waiting for background work, and changed the session ID. Everything else is the real Gateway.
- Requests, answers, the waiting message's state and the model's inputs are in [trace-a.json](trace-a.json), [trace-b.json](trace-b.json) and [trace-c.json](trace-c.json). The script is [driver.mts](driver.mts).
- The `main` side was recorded earlier on [`27282674a0c`](https://github.com/openclaw/openclaw/commit/27282674a0ca05db471fdee910f3d03a5fd8cb2e): [comparison](https://github.com/dankarization/openclaw-pr-proofs/blob/ac14d77b1a934e8b4cc34f99787d6fe0341403b3/230609/eecf4592242/README.md).
- Windows 11, Node 24.19.0, Chrome.
