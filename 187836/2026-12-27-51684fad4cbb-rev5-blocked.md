# Session sharing QA: blocked run

**Result: blocked.** The single synthetic run did not reach the session-sharing assertions and is not evidence that the PR's access controls pass.

- Tested integration commit: `51684fad4cbb4ad5b317f8a2316b6b7e6156b0a0`.
- Integration tree: `27478d80d2f6507f04f896c2c3e18982c23ee8a0`.
- Packaged build: `2026.12.21-51684fad4cbb-2026-12-27T01-14-16.986Z`; the Control UI and `dist/build-info.json` reported that build ID. This integration includes other changes and is **not** the current PR head.
- Fixture: packaged Gateway and matching Control UI on loopback; three isolated browser contexts using synthetic identities through a fixed-identity trusted-proxy fixture, with no administrative scope. Node 24.24.0; Playwright 1.66.0. This does not test an external identity provider.

## Observed

Between 01:34:36 and 01:34:38 UTC on 2026-12-27, the three synthetic roles `creator`, `selected`, and `excluded` each connected and the driver confirmed distinct server-created profile IDs, matching synthetic identities, non-admin read/write scopes, and successful `sessions.subscribe`. After the creator navigated to the new session route, the driver's wait for the UI Gateway connection timed out after 90 seconds. The run ended `BLOCKED_OR_FAIL` (exit 1); total duration was 116 seconds with a sampled process-group peak of 2787 MiB.

The run did **not** observe the first `chat.send`, creator-default behavior, a grant or revocation, a denial through `chat.history`, or behavior after reload. It produced no screenshots. Worker cancellation, events confidentiality, source-policy reload, media, fork and catalog race remain untested. The precise cause of the navigation timeout is not established. The data above are a redacted summary of the actual run; temporary state, credentials, synthetic profile IDs, and logs are not published.
