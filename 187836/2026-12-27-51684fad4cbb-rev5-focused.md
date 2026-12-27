# Session sharing QA: synthetic integration run

**Focused scenario: passed, with an open-UI observation.** This is a packaged integration build containing other changes, not the current PR head. It is not a complete security review or evidence for untested cases.

- Integration commit: `51684fad4cbb4ad5b317f8a2316b6b7e6156b0a0`
- Integration tree: `27478d80d2f6507f04f896c2c3e18982c23ee8a0`
- Gateway build metadata and Control UI build ID: `2026.12.21-51684fad4cbb-2026-12-27T01-14-16.986Z`
- Runtime: real packaged Gateway and Control UI, Node 24.24.0, Playwright 1.66.0. Three isolated browser contexts used distinct synthetic identities through fixed-identity loopback trusted proxies and a local synthetic model. Each client had read/write scopes and no admin scope. The Gateway created and identified the profiles; the proxy did not fabricate Gateway RPC responses.
- Config: `session.sharing.controlUiDefaultAccess = "creator"`; `session.sharing.accessPolicy` was absent.

## Observed on 2026-12-27, UTC

1. At 01:44:31, the creator sent the first synthetic message using the Control UI. The real `chat.send` succeeded, `sessions.describe` reported creator access, and the creator's history contained the marker.
2. Before a grant, both selected and excluded profiles received `INVALID_REQUEST` / session not found from `chat.history`; authenticated profile and scope controls had succeeded.
3. The creator granted the selected profile through the real `sessions.patch` with the actual expected session ID. Selected history contained the marker, and the marker was visible in the selected Control UI after reload. Excluded was denied history and the excluded UI did not show the marker.
4. The creator revoked selected access through a second real `sessions.patch`. Subsequent history requests by both selected and excluded were denied, while the creator could still read the marker.
5. **Open-UI observation:** 1.5 seconds after revocation, no selected-client events were observed in that short window, and the previously loaded marker was still visible in the selected tab. This records retained rendered content; it does not establish delivery of new confidential events or a cause, and the finite window does not prove event confidentiality.
6. The selected tab's full reload returned HTTP 404 and displayed “Conversation unavailable” without the marker. The [inspected screenshot, PNG encoded as base64](https://github.com/dankarization/openclaw-pr-proofs/blob/bb27c4e5198338427fa7a6b723ccdda090684cc6/187836/2026-12-27-51684-rev5-selected-after-revoke.png.base64), contains no profile IDs, session IDs or credentials. After returning to the UI and verifying the same synthetic profile, `chat.history` again returned session not found.

The driver reported `PASS` for this focused scenario at 01:44:39; the process exited 0, with a 35-second duration and a sampled peak of 2996 MiB. The screenshot is stored as base64 text because the connected repository tool accepts text files; decode it as a PNG to view locally.

## Limits

No claim is made for full event non-disclosure, media, restricted-history fork, source-policy hot reload, retained/foreground worker cancellation or late effects, catalog races, legacy lifecycle cases, or an external identity provider. Automatic handling or clearing of already rendered content after revocation was not established. No real accounts or user conversations were used. Earlier attempts stopped on driver/navigation issues and are not included as successful observations.
