# #223022 — image selection and thumbnail proof

**Result:** two targeted Chromium cases passed on candidate tree `72194e6ab4b8cc791e38e35ba9e4a1285ba98511`, based on `b5ddae01cbdd361ef1b08ecf04b6f45c4867c9b4`. The test blob was `f77e40a632108e59d7ba9719bf8dbabea0eee92a`. This is the candidate tree for the fork; no claim is made that it is the original PR head or a published fork commit.

The test ran the candidate's UI source through local Vite and Chromium with Playwright 1.66.0 and Node 24.24.0. The Gateway and image responses were synthetic fixtures; no real account or remote service was used. Bundled plugin selection was limited to `diagnostics-otel`, which has no settings UI. The capture-only Vite instrumentation inserted the before-click screenshot in memory after the existing preview and placeholder assertions; the source test and its assertions were not edited. The existing test captured the after-error frame.

At CSS viewports 1440×844 and 390×844, with device scale factor 2, the test checked that the unavailable thumbnail's 480px image request had the expected URL, image resource type, HTTP 200 and image/png MIME type. The failed thumbnail was represented by the numbered **2** placeholder with no broken `img`. After choosing it, the fixture returned HTTP 503 for the 1920px viewer rendition. The retained image and **1 / 2** remained visible, the error appeared above the thumbnail strip, and the test subsequently checked the longer error layout, zoom and successful retry to **2 / 2**.

## Desktop: CSS 1440×844, PNG 2880×1688

Before selecting the unavailable thumbnail:

![Desktop before selection](selection-before-1440.png)

After the viewer request failed:

![Desktop after selection error](selection-error-1440.png)

## Narrow viewport: CSS 390×844, PNG 780×1688

Before selecting the unavailable thumbnail:

![Narrow viewport before selection](selection-before-390.png)

After the viewer request failed:

![Narrow viewport after selection error](selection-error-390.png)

Vitest reported **2 passed, 8 skipped** in the targeted file; the group exited 0. The four PNGs were checked for their actual dimensions and visually inspected for private data. The sampled process-group peak was 2282 MiB and elapsed time was 27 seconds.

**Limits:** the pairs show two states of the same candidate build, not a before/after comparison of two revisions. The failure and recovery use route-intercepted synthetic image responses and a mock Gateway. They do not establish behavior with a real provider, another browser, a real device, or the separate thumbnail-HTTP-503 scenario. The exact Chromium version was not recorded.
