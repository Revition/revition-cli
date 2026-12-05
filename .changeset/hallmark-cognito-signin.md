---
"@revition/cli": minor
"@revition/cli-core": minor
---

`revition login` can sign in through Revition's own sign-in (Hallmark). A profile with a `hallmark` block (the user pool's sign-in domain, its token issuer and the CLI client id), or the `REVITION_HALLMARK_DOMAIN`, `REVITION_HALLMARK_ISSUER` and `REVITION_HALLMARK_CLIENT_ID` variables, switches the browser sign-in to that pool and `revition login --device` to the API's device-code routes. Profiles without it keep the current sign-in.
