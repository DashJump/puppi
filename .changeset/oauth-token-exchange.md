---
"@puppi/sdk": minor
---

A connector can exchange a long-lived credential for an access token. Set `auth: { scheme: "oauth" }` and pass `token: { url, form }` to `openApiClientOptions`. The client exchanges once per attempt, and a 401 renews the token once and repeats the call. `check()` reports a refused exchange as `authentication`. `signedJwt` signs the RS256 assertion for a JWT bearer grant.
