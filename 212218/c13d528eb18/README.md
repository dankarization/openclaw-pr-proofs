# Linked Telegram sender with session-only scopes, `c13d528eb18`

`telegram.png` is cropped from Telegram Desktop, recorded 1 January 2027. A packaged build of `c13d528eb18` ran with its own bot on production Telegram. The model was scripted, so the replies are fixed; the Gateway, the scopes and the session tools are real.

The sender is a person linked to a profile that can only read and write sessions, not an owner or admin.

1. `LSTART`: the agent starts a child session, and the child reports that it is ready.
2. `LNEXT`: the sender asks for a follow-up, and `sessions_send` submits it to that child.
3. `LREAD`: the agent reads the child's answer, `CHILD-RESULT-L15-897441df`.
