# #198119: a one-time reminder in someone else's topic

A packaged build of [`919049fb931`](https://github.com/dankarization/openclaw/commit/919049fb931f6678e336a22a9a5eee314c0739e4) ran with its own bot on production Telegram. The screenshot is from Telegram Desktop on 2 January 2027, cropped to the chat.

![A reminder is set, a repeating one is refused, and the reminder arrives](telegram.png)

The person who writes is linked to a Gateway profile with the scopes `operator.read` and `operator.write`. The role has `sessions.others: "none"`, and the profile didn't start this chat.

1. **"remind us in one minute"** created a one-time job with no tools, for this topic only.
2. **"repeat every minute"** was refused by the Gateway, and nothing was saved.
3. A minute after the first request the scheduler ran the job and posted the reminder in the same topic.

[model.log](model.log) has the model requests with the tool results. The first result shows the saved job: `deleteAfterRun: true`, `toolsAllow: []`, and delivery to this topic. In the last request the job ran without tools (`offered: []`).

## How it was done

- The model was scripted. It calls the real `automations` tool, first `plan` and then `add`, and writes a reply based on the result. Telegram, the Gateway, the role, the scheduler and the delivery are real.
- The topic was started by the same Telegram account before it was linked, so the Gateway has no profile as the creator of this chat.
- An earlier run on `fe0fa69b2ed` found a bug: the tool asks for `plan` before `add`, but `plan` was refused for such a person. The last commit fixes it, and the Gateway test now uses `plan` too.
