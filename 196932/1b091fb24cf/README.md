# Transcript echo per topic, `1b091fb24cf`

`telegram.png` is cropped from Telegram Desktop, recorded 1 January 2027. The bot ran on production Telegram from a packaged build of main plus this PR and #197334 (the two do not overlap). The voice note is a synthetic `.ogg` file. Transcription and the model were scripted, so the transcript and the reply are fixed texts; routing, config lookup and delivery are real.

- Top: a topic without the setting. The bot posts the transcript, then replies.
- Bottom: a topic with `echoTranscript: false`. The bot only replies, and the reply shows that it still got the transcript.
