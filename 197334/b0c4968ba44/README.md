# One name check after six follow-ups, `b0c4968ba44`

`telegram.png` is cropped from Telegram Desktop, recorded 1 January 2027, in a private topic with `session.refineTitles: true`. The bot ran on production Telegram from a packaged build of main plus this PR and #196932 (the two do not overlap). The model was scripted, so the names and replies are fixed texts; counting, the check request and the Telegram rename are real.

- Left: the first message named the topic "Watering the garden". Five follow-ups about a train trip did not change it.
- Right: after the sixth follow-up it became "Train trip to Batumi".

The model log shows exactly one check request for this chat.
