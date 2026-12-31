# The owner steers a subagent result turn from the Control UI

A real packaged Gateway with a local stand-in for the Telegram Bot API and a scripted model. Chrome is driven by Playwright. All names and messages are made up.

1. Sam asks in Telegram: "Ask a helper to count the orders, then make the report."
2. The agent starts a subagent. It finishes, and the agent starts working with its result.
3. The Gateway owner opens the same chat in the Control UI and sends "Wait, use the corrected list."

| | main [`7f56e056b5e`](https://github.com/openclaw/openclaw/commit/7f56e056b5e845f8154605af4c374d5aacc58c5a) | Fix [`08bbc2dc7e7`](https://github.com/dankarization/openclaw/commit/08bbc2dc7e7b8c87b87c466eb3aaf2d81db89193) |
|---|---|---|
| The correction | Refused with `tool_authority_mismatch`, waits in the queue | Joins the running turn |
| Report in Telegram | "Report from the old list." | "Report from the corrected list." |
| After that | A second run answers in the Control UI | Nothing more is sent |
| Recording | [main.mp4](main.mp4) | [fix.mp4](fix.mp4) |
| Last screen | [main.png](main.png) | [fix.png](fix.png) |
| Trace | [main.json](main.json) | [fix.json](fix.json) |

The report goes to Telegram, so the Control UI does not show it. The traces list everything the bot sent.

Script: [driver.mts](driver.mts).
