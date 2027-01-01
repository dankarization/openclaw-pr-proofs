# #196932: voice transcripts per group and topic

A packaged build of [`6b344d3ad12`](https://github.com/dankarization/openclaw/commit/6b344d3ad12) ran with its own bot on production Telegram, in one test group with topics. The screenshots are from Telegram Desktop on 1 January 2027, cropped to the chat.

![Three topics in Telegram](telegram.png)

| Topic | Setting | Audio | What the bot posted |
|---|---|---|---|
| A, 23:37 | Nothing of its own, so `groups."*"` applies (`false`) | "Please water the roses at six." | Only the reply |
| B, 23:37 | `echoTranscript: true` | "Please water the tulips at seven." | The transcript and the reply |
| C, 23:38 | `requireMention: true`, transcripts off as in A | "Please water the roses at six.", without the bot's name | Nothing |
| C, 23:38 | Same | "Garden helper, please water the lilies at eight." | Only the reply, so the bot heard its name |
| B, 23:39 | `echoTranscript: true`, but the global switch is now off | "Please water the violets at nine." | Only the reply |

The global `tools.media.audio.echoTranscript` was on for the first four. The bot's name for mentions was "garden helper".

```json
{
  "*": {
    "echoTranscript": false
  },
  "<group>": {
    "requireMention": false,
    "topics": {
      "85": {
        "echoTranscript": true
      },
      "88": {
        "requireMention": true
      }
    }
  }
}
```

## What was scripted

- The audio files were made with Windows speech synthesis and sent as `.ogg` attachments.
- The transcription command returned a prepared text for each file. The model answered from the transcript it got in its input, and [model.log](model.log) shows what that was for each message. There is no entry for the audio without the bot's name.
- Telegram, the Gateway, the settings and the mention check are real.
