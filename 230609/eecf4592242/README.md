# #230609: steering a running command, `main` and this PR side by side

Both sides ran the same script in a real browser: the built Control UI, a real local Gateway and a scripted model. Each chat starts a real shell command that keeps running until the script releases it.

| | Commit |
|---|---|
| `main` | [`27282674a0c`](https://github.com/openclaw/openclaw/commit/27282674a0ca05db471fdee910f3d03a5fd8cb2e) |
| this PR | [`eecf4592242`](https://github.com/dankarization/openclaw/commit/eecf4592242f0af8610a3acc680d92b3d0015012), which merges that `main` |

![Send now on main and on this PR](send-now.gif)

## What happened

| Scenario | `main` | This PR | Recordings |
|---|---|---|---|
| 1. Saved Steer, normal send | Waits for the command | Waits for the command | [main](main/1-ordinary-steer.mp4), [PR](pr/1-ordinary-steer.mp4) |
| 2. **Send now** | Not offered | The agent reads the message at once and the command keeps running. The card says "interrupted", also after a reload | [side by side](side-by-side-2-send-now.mp4) |
| 3. Steer on a queued message | Waits for the command | Waits for the command | [main](main/3-queue-row-steer.mp4), [PR](pr/3-queue-row-steer.mp4) |
| 4. Connection drops, the Gateway got the Steer | Not sent again | Not sent again | [main](main/4-steer-reply-lost.mp4), [PR](pr/4-steer-reply-lost.mp4) |
| 5. Connection drops before **Send now** arrives | Not offered | Says it could not confirm. A second click works. The card can say "failed" for a moment before it says "interrupted" | [PR](pr/5-send-now-lost.mp4) |
| 6. The Gateway refuses the Steer | No explanation | Explains it next to the message | [side by side](side-by-side-6-gateway-refusal.mp4) |
| 7. Busy, incompatible, no active reply, target ended | No explanation | Each message keeps its own reason. Cancelling the message removes it | [main](main/7-refusal-reasons.mp4), [PR](pr/7-refusal-reasons.mp4) |
| 8. Message from another client | No explanation | Explains that it stays queued | [main](main/8-other-sender.mp4), [PR](pr/8-other-sender.mp4) |
| 9. Connection drops before the Steer arrives | No explanation | Says it could not confirm | [side by side](side-by-side-9-steer-request-lost.mp4) |

In scenarios 4 and 9 the model received the message once on both sides. The page never repeated a steering request on its own.

The short "failed" label in scenario 5 appeared in 2 of 5 runs. The recording is one of them. Three seconds after the reply the card said "interrupted" in every run where that was checked.

## How it was done

- A small proxy between the page and the Gateway logged every request. It cut the connection in 4, 5 and 9. In 6 it changed the session ID so that the Gateway itself refused. In 7 it replaced the answers.
- Requests, answers and model inputs are in [main/trace.json](main/trace.json) and [pr/trace.json](pr/trace.json). Scenario 5 was recorded again on the same commit, with its own [trace](pr/trace-5-send-now-lost.json). The script is [driver.mts](driver.mts).
- Windows 11, Node 24.19.0, Chrome. All data is made up.
