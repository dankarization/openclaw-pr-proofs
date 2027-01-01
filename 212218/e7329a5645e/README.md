# #212218: finished child work returns to a Telegram topic

A packaged build of [`e7329a5645e`](https://github.com/dankarization/openclaw/commit/e7329a5645eab74a52e12175bc2a563e1c2e6deb) ran with its own bot on production Telegram. The screenshot is from Telegram Desktop on 1 January 2027, cropped to the chat. It was taken more than a minute after the second request.

![Two requests, one answer](telegram.png)

The person who writes is linked to a Gateway profile that can only read and write sessions. The role has `sessions.others: "none"`, and that profile didn't start this chat.

1. **First request.** The agent started two child sessions and yielded. Both children finished, and their results came back to the topic as one answer. The agent was woken after the first child too, and then answered `NO_REPLY`, which isn't posted.
2. **Second request.** The agent started two children again. While they were still working, I removed the person's link with `users.unlinkChannelIdentity`. Then both children finished. The agent's turn in the topic didn't start, and nothing was posted.

[model.log](model.log) has every model request from the first message in the picture on. After the last two `answered` lines there is no new `parent` line. The Gateway logged this instead:

```text
requester settle wake failed: OpenClaw did not start this request. Your access to this Gateway has ended. Ask a Gateway admin to restore it.
```

## How it was done

- The model was scripted. It calls `sessions_spawn` twice, then `sessions_yield`, and writes the combined answer only when both child results are in its input. Telegram, the Gateway, the role and the session tools are real.
- The topic was started by the same Telegram account before it was linked, so the Gateway has no profile as the creator of this chat.
- In the second run the children waited for a file, so that the link could be removed before they finished.
