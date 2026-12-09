# V3 Public Authentication and User-Based Beta Rollout

**Status:** Client implementation pushed to both client `main` branches on 2026-12-08; deployment configuration cleanup and live verification remain pending.

**Scope:** Make V3 login, registration, forgot-password, and reset-password pages available to everyone; replace IP-based beta routing with user-based routing for the existing V3 beta.

## Implementation note (2026-12-08)

- Public V3 authentication no longer uses IP lookup. After login or registration, a fresh session check supplies `v3UiBeta`; beta users stay in V3 and non-beta users continue to the legacy experience. The V3 trade builder remains gated by `v3UiBeta`.
- Once the new client deployments are built, remove obsolete `VITE_ALLOWED_IPS` and `VITE_ENABLE_SSO_REDIRECT` values from both clients' Netlify contexts. Keep `VITE_NEW_CLIENT_URL` on the legacy client and `VITE_OLD_CLIENT_URL` on V3; both are still used for cross-client redirects.
- No Netlify variables or server environment values were changed as part of the code push. `V3_TRADE_LINK_EMAIL_ALLOWLIST` belongs to the server environment and is cached by the running process. After changing it, recreate the server `app` container for the intended environment; a plain container restart retains its original environment. The allowlist also participates in V3 trade-email link eligibility when its separate feature flags are enabled.
- Staging and production rollout verification remain outstanding. Deploy the V3 client before relying on unconditional legacy auth redirects, and verify the configured API target before performing staging writes.

## Context and desired outcome

The first-pass V3 trade builder is live for existing beta users; see the [V3 trade builder release record](./v3-trade-builder-plan.md). The user wants public authentication pages on V3 for everyone, while keeping the authenticated beta rollout selective. This does **not** approve enabling the builder for all users, retiring the legacy client, or changing the backend's authorization rules.

Implemented client behavior:

- Unauthenticated users can reach V3 login, registration, forgot-password, and reset-password without an IP check.
- After login or registration, use a freshly resolved session's `v3UiBeta` eligibility for beta routing; preserve access to the old client for non-beta users and legacy-only functionality.
- Keep SSO, trade-action links, return destinations, and the existing authentication and staff authorization protections intact. `v3UiBeta` is a client rollout control, not an API security boundary.
- Do not broaden public trade review or other non-authentication pages. Authenticated users and valid magic-link tokens can use V3 trade review; other anonymous review traffic follows the legacy fallback.

## Pre-implementation behavior and pitfalls

- The legacy router now sends public auth routes to V3 independent of IP and uses `v3UiBeta` from a session for applicable beta routes. The old `src/utils/ipFeatureFlag.js` helper is no longer used by the router.
- The V3 router and auth store no longer use IP lookup for public auth or trade-review eligibility. Trade review remains available to authenticated users and valid magic-link tokens.
- V3 login and registration refresh the session before choosing a beta destination. `VITE_ENABLE_SSO_REDIRECT` no longer controls post-login routing; the login/SSO mutation response is not used as a substitute for refreshed session eligibility.
- Legacy auth routes and V3 use different URL conventions. The legacy redirect currently constructs auth URLs using the path and hash, dropping query parameters; old reset links can use `?u=...`, while V3 reads `#token=...`. Registration and login return destinations also need mapping. Never log tokens or preserve them in an unsafe URL location.
- Trade-review magic links, existing sessions, SSO fragments, redirects to legacy-only paths, and staff authorization have separate rules. Avoid redirect loops between domains and preserve the intended destination without allowing open redirects.
- Server `src/utils/v3TradeLinkEmailAllowlist.ts` derives `v3UiBeta` from `V3_TRADE_LINK_EMAIL_ALLOWLIST`, a case-insensitive, comma-separated list. It also controls eligibility for V3 trade-email links when their separate flags are enabled. `*` enables every non-empty email: do not use it for a selective beta. The parsed list is cached in the server process.
- The production and staging Docker services consume separate host `.env` files; the allowlist is **not** a Netlify variable. Changes require recreating the appropriate server container. Netlify's `VITE_*` variables are client build configuration and require a deploy to take effect; audit contexts before removing obsolete settings.

## Implementation and remaining rollout

1. **Done 2026-12-08 — V3 client.** Removed IP checks from auth routing/session checks, kept authentication/staff guards and the builder's `v3UiBeta` gate, and routed after a fresh session check while retaining safe return paths, magic links, and SSO.
2. **Done 2026-12-08 — Legacy client.** Routed public auth entry points to V3 without IP checks, mapped legacy reset/registration/login inputs, and kept session-based eligibility for beta routes plus legacy fallbacks.
3. **Pending — deployment configuration.** Remove obsolete `VITE_ALLOWED_IPS` and `VITE_ENABLE_SSO_REDIRECT` values from both clients' Netlify contexts. Retain `VITE_NEW_CLIENT_URL` on the legacy site and `VITE_OLD_CLIENT_URL` on V3. Rebuild/deploy each client after changing Netlify configuration.
4. **Pending — staged/live verification.** Deploy V3's compatible public auth behavior before relying on unconditional legacy auth redirects. Verify beta/non-beta routing, cross-client loops, return paths, magic links, and a coordinated rollback. Confirm the staging API target before writes: its proxy shares a hostname with production and uses `Referer`, defaulting unmatched requests to production.

## Acceptance and testing

- On a non-allowlisted IP and with IP lookup unavailable, login, registration, forgot-password, and reset-password render in V3 without bouncing between clients.
- A beta account reaches the V3 builder after session eligibility is refreshed; a non-beta account reaches the intended legacy experience, including direct access attempts to `/trades/new`. Confirm behavior for already-authenticated users and logout.
- Old and new registration and reset links retain their required inputs; expired/invalid tokens produce appropriate errors. Exercise actual reset and registration with safe test accounts.
- Preserve safe login return destinations, SSO token exchange in both directions, query strings and fragments where appropriate, and legacy-only pages. Test invalid or expired SSO tokens, network/session-check failures, and no redirect loops.
- Verify trade-action email links and magic tokens, public and authenticated trade review, and staff-only pages for permitted and non-permitted users. Verify backend authorization remains unchanged.
- Add focused client unit/router tests and end-to-end coverage for beta/non-beta users, IP-independent entry, token compatibility, and both-client redirects. Run the affected tests, lint, formatting checks, and type-checks according to each application's instructions.
- Use staging test accounts; staging email uses an override but Discord DMs can reach actual accounts. Confirm a staging deployment and production rollout/rollback procedure before changing production.

## Relevant files

- Legacy client: `TradeMachineClient/src/router/index.js`, `src/router/authRoutes.js`, `src/router/guards.js`, `src/utils/ipFeatureFlag.js`, `src/views/Auth/Login.vue`.
- V3 client: `NewTradeMachineClient/src/router/index.ts`, `src/router/tradeReviewAccess.ts`, `src/stores/auth.ts`, `src/composables/useFeatureFlag.ts`, `src/components/forms/auth/LoginForm/LoginForm.vue`, `src/views/auth/ResetPasswordView.vue`.
- Server: `TradeMachineServer/src/utils/v3TradeLinkEmailAllowlist.ts`, `src/api/routes/v2/routers/auth.ts`, `src/api/routes/AuthController.ts`, `docker-compose.prod.yml`, `docker-compose.staging.yml`.
