# #197334: a second look at an automatic chat title

A built Gateway and Control UI from [`6d155059caa`](https://github.com/dankarization/openclaw/commit/6d155059caa24fce6ef3e0fdd8e1871965fb83f5), Chrome, and a scripted model. `session.refineTitles` is `true`. The script types into the real composer, reads the title from the chat header after every reply, reloads the page, and reads the saved row with `sessions.list`. All data is made up.

![The title after the fifth and after the sixth follow-up](title.png)

| Chat | After five follow-ups | After the sixth | After the seventh and a reload | Title requests | Recording |
|---|---|---|---|---|---|
| The subject changes | Watering the garden | **Train trip in Georgia** | Train trip in Georgia | 1 first title, 1 check | [video](trip.mp4) |
| The subject stays | Balcony tomatoes | Balcony tomatoes | Balcony tomatoes | 1 first title, 1 check | [video](garden.mp4) |
| The person renames the chat while the check runs, and the model answers after that | Descaling a kettle | **My kettle notes** | My kettle notes | 1 first title, 1 check | [video](renamed.mp4) |

- The input of every check is in [trace-on.json](trace-on.json): the current title and the seven user messages.
- [The rename while the request was still open](renamed-1-renamed-while-the-request-runs.png), and [the same chat after a reload](renamed-3-after-reload.png).
- **Setting off.** In a second run without the setting, the first two chats kept their titles and the model got no check requests. In the third chat the script waited 60 seconds for a check, none came, and it stopped there. [trace-off.json](trace-off.json).

The model is scripted, so the titles are fixed texts. This shows when the check runs and whose title wins, not how well a real model picks titles.

Script: [driver.mts](driver.mts). Windows 11, Node 24.19.0, Chrome.
