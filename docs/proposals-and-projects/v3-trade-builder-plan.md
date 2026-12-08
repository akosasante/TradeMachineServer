# V3 Trade Builder Migration Plan

**Status:** Server Phases 0 and 4 and client Phases 1–3 are implemented and deployed to staging; their feature PRs remain unmerged to `main`. Phase 5 has notification rendering tests and partial live verification.
Notification recipient/channel preview is out of scope; current search and ownership-warning presentation intentionally differs from the original proposal.
**Created:** 2026-11-09
**Repos:** NewTradeMachineClient, TradeMachineServer, TradeMachineEx (verification only)

Replace the legacy Vue 2 `/make_trade` stepper with a V3 builder in NewTradeMachineClient, backed by tRPC `/v2` procedures and Prisma v2 DAOs. The builder uses two destination-focused columns ("what each team gets"), asset pickers, and a Build → Review → Send flow. Saved drafts remain planned for V3, but are excluded from the initial first pass.

This is a living plan to follow across sessions. Checked items distinguish implemented work and specific verification from the remaining release and QA work. Related: [ADR 0003](../adr/0003-trade-builder-v2-daos.md), [ADR 0004](../adr/0004-v3-trade-builder-first-pass-contract.md), [ADR 0005](../adr/0005-trpc-pagination-conventions.md), [trade-builder-api-proposal.md](./trade-builder-api-proposal.md), [ADR 0002](../adr/0002-staff-trade-search-postgres-structured.md).

## Decisions so far

- **Layout:** each panel shows what one team receives. On desktop, your team is on the left and the right panel switches between the other participants (tabs when there are few short names, a dropdown otherwise). On mobile, one panel shows at a time, with a team selector that includes your team.
- **Multi-team transfers:** any participant can send to any other participant (e.g. Team B → Team C in a trade you build). The destination-focused layout handles this naturally; Review shows every team's gets and sends.
- **Asset picker:** each desktop column always shows its picker below its receiving team; mobile uses a full-screen sheet. It switches between **Players** and **Picks**; there is no "All" mode.
- **Searching players:** search by name (debounced 200–300 ms) and filter by MLB/MiLB.
- **Searching picks:** structured filters (season, type, round). Picks are listed before any filter is chosen.
- **Ownership:** the recorded owner (`currentOwner` / `leagueTeamId`) decides what is shown first, but never limits search results. Both our DB and ESPN can be stale while trades are pending, so:
  - Empty and filtered searches include other owners' assets; recorded-owner matches are ordered first, without visual grouping.
  - Assets with a different or unknown recorded owner can be added without an interrupting confirmation; warnings appear in Review and do not block sending.
- **What blocks sending:** the same asset added twice, a team sending to itself, no assets, or fewer than two teams.
- **Initial first pass:** the proposal lives only in the client (Pinia) until Send. Send makes one server call that creates and requests the trade together. Leaving with unsent changes shows a warning; losing the proposal on page refresh is acceptable for now. Saved drafts remain planned for a later V3 increment; see [ADR 0004](../adr/0004-v3-trade-builder-first-pass-contract.md).
- **Search engine:** existing Postgres case-insensitive search via Prisma. No Elasticsearch, client-side search index, or `pg_trgm` until measurements show a need.
- **No live ESPN calls** while building a trade.
- **Still deferred** (per ADR 0003): position filters, roster limits, flagging assets already in pending trades, configurable pick-trade date. Also consider an original-owner filter for draft picks.

## Process

This follows our usual migration process, with one change: **define the tRPC contract first** (Phase 0), so store wiring and MSW mocks are built against the real request/response types instead of guessed ones.

1. Contract: settle first-pass behavior and pagination ADRs; add zod schemas + stubbed tRPC procedures, publish `@akosasante/trpc-types`.
2. Break the screen into reusable components; component tests + Storybook.
3. Connect to the Pinia store / API (mocked).
4. MSW mock routes + Playwright e2e tests.
5. Real DAOs behind the endpoints.
6. Notification queue publishing (TradeMachineEx changes if needed).

## Screens

These original sketches illustrate the flow, not the current picker controls,
grouping, headings, ownership confirmation, or notification preview.

### Desktop: Build

```text
┌───────────────────────────────────────────────────────────────────────────┐
│ New trade                     Teams: [Your Team] [Team B] [Team C] [+ Add]│
│ ① Build ─── ② Review                                                      │
├────────────────────────────────────┬──────────────────────────────────────┤
│ YOUR TEAM GETS        Receives 2   │ [Team B ▾] or [Team B | Team C]      │
│                       Sends 3      │ TEAM B GETS          Receives 2      │
│ From Team B                        │                      Sends 1         │
│   Player A   MLB · NYY        [×]  │ From Your Team                       │
│ From Team C                        │   Player C   MiLB · TOR         [×]  │
│   2027 MLB Rd 1 (orig. C)     [×]  │   Player D   MLB · BOS  ⚠       [×]  │
│                                    │   ⚠ Recorded owner: Team C           │
│ [+ Add assets]                     │ [− Close picker]                     │
│                                    │ ┌──────────────────────────────────┐ │
│                                    │ │ From: [Your Team ▾]              │ │
│                                    │ │ [ Players | Picks ]              │ │
│                                    │ │ [Search player name…] [Level ▾]  │ │
│                                    │ │ Recorded on Your Team            │ │
│                                    │ │   Player E   MLB · SEA     [+]   │ │
│                                    │ │   Player C   MiLB · TOR  Added   │ │
│                                    │ │ Other matches                    │ │
│                                    │ │   Player F   MLB · LAD     [+]   │ │
│                                    │ │   (Recorded: Team C)             │ │
│                                    │ │ [Load more]                      │ │
│                                    │ └──────────────────────────────────┘ │
├────────────────────────────────────┴──────────────────────────────────────┤
│ 1 warning                                              [Review trade →]   │
└───────────────────────────────────────────────────────────────────────────┘
```

### Asset picker: Picks mode

```text
│ From: [Your Team ▾]                  │
│ [ Players | Picks ]                  │
│ [Season ▾] [MLB/MiLB ▾] [Round ▾]    │
│ Recorded on Your Team                │
│ 2027 MLB · Round 1                   │
│   Originally Team C            [+]   │
│ 2027 MLB · Round 2                   │
│   Originally Your Team         [+]   │
│ Other matches                        │
│ 2027 MLB · Round 1                   │
│   Originally Team D            [+]   │
│   (Recorded: Team D)                 │
```

### Mobile: Build

```text
┌──────────────────────────────┐
│ New trade         ① Build    │
│ Teams: You, B, C   [Edit]    │
│ Receiving team               │
│ [Your Team · 2 assets     ▾] │
│ From Team B                  │
│   Player A  MLB · NYY  [×]   │
│ From Team C                  │
│   2027 MLB Rd 1        [×]   │
│ [+ Add assets]               │
├──────────────────────────────┤
│ 1 warning      [Review →]    │
└──────────────────────────────┘
```

### Mobile: Asset sheet

```text
┌──────────────────────────────┐
│ [Close]   Add to Team B      │
│ From: [Your Team ▾]          │
│ [ Players | Picks ]          │
│ [Search player name…]        │
│ [Level ▾]                    │
│ Recorded on Your Team        │
│   Player E  MLB · SEA  [+]   │
│   Player C  MiLB   Added     │
│ Other matches                │
│   Player F  MLB · LAD  [+]   │
│   Recorded: Team C           │
├──────────────────────────────┤
│        Done · 2 added        │
└──────────────────────────────┘
```

The keyboard does not open automatically when the sheet opens, so users can browse or switch to Picks first. Pick filters wrap to two rows on narrow screens.

### Review (all screen sizes, stacked)

```text
┌──────────────────────────────────────────────┐
│ ① Build ─── ② Review                         │
│ YOUR TEAM                                    │
│   Gets:  Player A (from B)                   │
│          2027 MLB Rd 1 (from C)              │
│   Sends: Player C → B, Player D → B          │
│ TEAM B                                       │
│   Gets:  Player C, Player D (from You)       │
│   Sends: Player A → You, Player G → C        │
│   ⚠ Player D recorded owner: Team C          │
│ TEAM C                                       │
│   Gets:  Player G (from B)                   │
│   Sends: 2027 MLB Rd 1 → You                 │
│ Notifications: Team B owners via email +     │
│ Discord; Team C owners via email             │
│ [← Back to build]             [Send trade]   │
└──────────────────────────────────────────────┘
```

## Phases

### Phase 0: Specification and contract (blocks everything else)

- [x] Audit the legacy `/make_trade` flow and admin/script paths for behavior to preserve or intentionally change: who can start a trade, how recipient teams are chosen, what happens after sending, which notifications go out, and any admin-specific behavior.
- [x] Write ADR 0004 recording the **initial first-pass** contract: saved drafts remain planned for V3 but are not part of this first pass; single create-and-request call on Send; non-blocking ownership warnings; searches not limited to recorded owners; nested router rationale; no separate validation endpoint; async notification and retry semantics. It supersedes draft-related assumptions only for this initial flow, not later-V3 saved drafts or the legacy draft lifecycle. Update the ADR index.
- [x] Write ADR 0005 defining when new tRPC endpoints should use `page`/`pageSize`, `skip`/`take`, or cursor pagination, including use cases, limits, stable ordering, and metadata. Apply it to builder asset search and update the ADR index.
- [x] Define zod input/output schemas (location: nested `trades.builder.*` router):
  - `searchTeams` — team picker; reuses `TeamDAO.searchTeams`.
  - `searchPlayers` — `{ q?, level?, preferredOwnerTeamId?, skip, take }` → rows with recorded owner and an `ownedByPreferred` flag.
  - `searchPicks` — `{ season?, type?, round?, preferredOwnerTeamId?, skip, take }` → rows with current and original owner and an `ownedByPreferred` flag.
  - `createAndRequest` — proposed trade → `{ tradeId }`, with authoritative validation during send.
  - No separate `validate` procedure in the initial first pass; `createAndRequest` performs authoritative validation (see ADR 0004).
  - Proposed trade shape: `{ participants[], items[{ type, assetId, senderTeamId, recipientTeamId }] }`.
- [x] Stub the procedures with explicit output schemas and typed test fixtures; unimplemented handlers fail with `NOT_IMPLEMENTED` rather than returning fake results.
- [x] Build the declarations, bump `@akosasante/trpc-types` to `1.18.0`, publish it, and update its changelog.

### Phase 1: Components (after Phase 0 contract; parallel with Phase 2)

Each component gets Storybook stories and component tests (see NewTradeMachineClient `ai-docs/TESTING_PATTERNS.md`). Reuse existing V3 components where possible: team chips, select/dropdown, asset rows from Trade Review, buttons, badges.

- [x] `TradeBuilderLayout` — Build/Review headings, sticky footer, desktop/mobile layout switching.
- [x] `TradeParticipantsBar` — team chips + team-picker popover (desktop) / sheet (mobile); confirm when removing a team that has assets.
- [x] `ReceivingTeamPanel` — assets grouped by sending team, receives/sends counts, remove buttons, warning badges.
- [x] `RightPanelTeamSwitcher` — tabs or dropdown, with asset counts per team (including zero).
- [x] `AssetPicker` — source-team selector + Players/Picks switch; preserves each mode's search/filters while open.
  - [x] `PlayerSearchPane` — name search, level filter, flat results, load more.
  - [x] `PickSearchPane` — season/type/round filters and pick list.
  - [x] `AssetResultRow` — Add / Added / "already going to Team C" states, recorded-owner note.
- Ownership mismatches and unknown owners are flagged in Review rather than requiring an add-time confirmation.
- [x] `TradeReviewSummary` — every team's gets/sends and ownership warnings.
- [x] `MobileReceivingTeamSelector`, `AssetPickerSheet`.

### Phase 2: State and data (after Phase 0 contract; parallel with Phase 1)

- [x] `useTradeBuilderStore` (Pinia): participants, items, selected right-hand team; derived per-team counts, structural errors, ownership warnings. Actions: add/remove team, add/remove/move asset, reset. Duplicate assets must be impossible.
- [x] `useAssetSearch` composable: debounce, ignore stale responses, short-lived LRU cache (~30 entries, ~45 s TTL, as in ADR 0002), pagination. Unit tested.
- [x] Unsaved-changes guard: router leave guard + `beforeunload` warning.

### Phase 3: Views, mocks, and e2e (after Phases 1 and 2)

- [x] `/trades/new` route with Build and Review steps sharing the store. Gated by `v3UiBeta`; others fall back to legacy `/make_trade`.
- [x] MSW handlers in `src/mocks` for every builder procedure, including large result sets, ownership mismatches, and validation errors.
- [x] Mock tRPC tests for login/session, batched and single requests, search filters/pagination, and invalid proposals; mock login state survives a reload in the same browser session.
- [x] Creator-team loading/retry and ambiguous send-outcome handling are covered by view tests.
- [x] Playwright tests using intercepted API responses:
  - [x] Two-team trade, start to send.
  - [x] Three-team trade including a Team B → Team C transfer.
  - [x] Adding an asset with an ownership mismatch.
  - [x] Duplicate asset prevented.
  - [x] Mobile-viewport run of the main path.
  - [x] Leaving with unsent changes.
- [x] Manually exercise the actual local MSW service worker for login/session and desktop/mobile builder search, ownership warning, review, and mock send.
- [x] Deploy the builder to the [staging branch site](https://staging--ffftemp.netlify.app/trades/new) and exercise it against the staging backend.
- [x] Manually test a two-person trade on desktop and mobile in staging.
- [ ] Verify a separate Netlify deploy preview for PR #16; staging is a branch deploy, not evidence of a PR deploy preview.

### Phase 4: Server implementation (after Phase 0; can overlap Phases 1–3)

- [x] Search: extend `PlayerDAO.searchPlayers` and `DraftPickDAO.searchEligiblePicks` so the preferred owner's assets rank first without filtering others out (ordering expression, or two queries: preferred owner, then everyone else).
- [x] Validation: `createAndRequest` validates active participants and asset existence in the send transaction; schema validation rejects structural errors, while ownership mismatches remain non-blocking warnings. There is no separate validation endpoint in this first pass.
- [x] `createAndRequest`: one DB transaction creates participants + items directly in status `REQUESTED` (no intermediate draft). Notification enqueue failures after commit are logged and surfaced without returning success, as specified by ADR 0004.
- [x] Authorization: requesting user must own the creator team; all participating teams must be active.
- [x] Replace the Phase 0 stubs and run DAO unit and route integration tests. The full server suite passed against isolated test services (94 suites, 1,093 tests passed, 4 skipped); build, typecheck, and lint also passed. Republish trpc-types only if types change.

### Phase 5: Notifications (after Phase 4 `createAndRequest`)

- [x] After the transaction commits, enqueue the same trade-request notifications as the legacy flow: Oban email + Discord DM via `ObanDAO`, gated by `userSettings`. No Slack/Bull jobs for builder-created trades.
- [x] Add TradeMachineEx email and Discord DM rendering tests for a three-team trade with cross-team transfers (PR #31; 25 targeted tests passed). Ownership warnings remain in builder Review, not notification content.
- [x] Verify staging email delivery and accept, decline, and submit actions from email links for a two-person trade; verify tradebot DMs for a user with Discord notifications enabled.
- [x] Verify staging proposal email delivery for all recipients of a four-team trade.
- [ ] Verify a multi-team request DM end to end, including a cross-team transfer. The rendering tests do not verify deployed worker delivery.
- [ ] Verify a multi-team trade with an ownership mismatch in builder Review and the existing Trade Review page.

### Phase 6: Rollout

- [x] Route the shared navigation's "Request trade" action to `/trades/new` for beta users and through legacy SSO for others.
- [ ] Before releasing the beta client, deploy and verify the working backend. The owner accepts that the shared `v3UiBeta` gate grants existing beta users builder access.
- [ ] Verify cross-service traces, correlated logs, search/send latency and errors, and notification queue/worker health in Grafana using safe staging traffic.
- [ ] Document and validate recovery for ambiguous sends and partial notification enqueue failures, plus a client rollback that does not disable unrelated V3 functionality.

Making V3 the default for everyone and eventually removing `/make_trade` are outside the current beta release scope and require a separate decision.

## Implementation notes and deviations

- **Contract:** ADR 0004 selects a single `createAndRequest` mutation with authoritative validation during send; there is no separate `validate` procedure in the initial first pass. ADR 0005 adds pagination conventions and applies `skip`/`take` to builder searches.
- **Phase 1 integration boundary:** the client work is a controlled, fixture-backed component prototype with Storybook stories and tests. It does not include a Pinia store, route, or live API calls; those remain for Phases 2–3.
- **Phase 2 integration boundary:** the Pinia store, typed asset-search composable, and unsaved-changes guard are wired into the Phase 3 builder.
- **Search presentation:** unfiltered browsing includes other owners' assets, and results are flat rather than grouped by recorded owner. This is the agreed current UX.
- **Mock submission:** the mock returns a trade ID but does not persist the trade; real persistence and notifications remain Phases 4–5.
- **Ownership confirmation:** the picker allows mismatched or unknown-owner assets to be added immediately and surfaces warnings in Review. This intentionally replaces the originally proposed add-time confirmation.
- **Notification preview:** `TradeReviewSummary` shows teams' gets/sends and ownership warnings. A preview of notification recipients or channels is out of scope.
- **Additional client branch scope:** the Phase 1 branch also refactors shared button/search-input components used by existing screens, adjusts shared radius tokens, updates Node/MSW/package tooling, and adds the trade-builder design guide. Review these cross-cutting changes along with the builder components.
- **Merge and staging state:** client PRs #14, #15, and #16 are stacked; server Phase 4 PR #213 is stacked on Phase 0 PR #212. Server staging includes merge `650a2176` and client staging includes merge `9ba4057`; these staging merges do not merge the feature PRs to `main`. TradeMachineEx PR #31 also includes tracing and logging fixes; the deployed service processes both staging and production queues.
- **Release safety:** `v3UiBeta` also controls existing V3 functionality and is not a builder-specific kill switch. The owner accepts this shared beta audience; verify the backend first and retain an independent client deployment rollback. The authenticated builder API is not gated by this UI flag.

## Backend vs frontend work

| Area | Frontend (NewTradeMachineClient) | Backend (TradeMachineServer) | TradeMachineEx |
|---|---|---|---|
| Contract | Consume published types | zod schemas, stub procedures, publish types package | — |
| UI | Components, stories, component tests, views, route | — | — |
| State | Pinia store, search composable, cache | — | — |
| Mocks / e2e | MSW handlers, Playwright | — | — |
| Search | Debounce, paging, flat display | Owner-first ranking, filters, paging | — |
| Validation | Instant client-side checks | Authoritative check before saving | — |
| Persistence | — | Single transaction: create + request | — |
| Notifications | Review shows trade details, not notification preferences | Enqueue Oban jobs, respect user settings | Verify worker rendering and delivery |

## Relevant files

- `TradeMachineServer/src/api/routes/v2/routers/trade.ts` — add builder procedures or mount a sub-router.
- `TradeMachineServer/src/DAO/v2/TradeDAO.ts` — builder write methods to reuse/adapt.
- `TradeMachineServer/src/DAO/v2/PlayerDAO.ts`, `DraftPickDAO.ts`, `TeamDAO.ts` — search.
- `TradeMachineServer/src/services/tradeBuilder/tradeValidator.ts`, `notificationPrefs.ts`.
- `TradeMachineServer/src/DAO/v2/ObanDAO.ts` — notification enqueueing.
- `TradeMachineServer/packages/trpc-types/` — version bump + changelog.
- `NewTradeMachineClient/src/{components,stores,composables,views,router,mocks}/`, `NewTradeMachineClient/e2e/`.
- `NewTradeMachineClient/ai-docs/TESTING_PATTERNS.md` — Storybook/Pinia conventions.
- `TradeMachineClient` (Vue 2) make-trade screens — reference for the behavior audit.
- Design explorations: `new builder experiments/` on the `backup/2026-11-05` branch of the TradeMachine (Infra) backup repo (V1 three-column and V2 stepper prototypes).

## Verification

1. Each phase ends with its tests passing: component tests and stories (1), store/composable unit tests (2), mock-handler tests plus Playwright with intercepted API responses (3), server unit + integration tests (4), Oban job assertions in integration tests (5). Phase 3 also had a separate manual browser check using the actual local MSW worker. Ex rendering tests passed; the DB-backed worker integration tests were not run locally, and PR #31's CI setup needs attention.
2. Contract check: the client type-checks against the published `@akosasante/trpc-types` version.
3. Search performance: check query plans for representative player searches with and without a preferred owner. Consider `pg_trgm` only if consistently slow.
4. Manual staging checks reported by the project owner: a two-person trade on desktop and mobile, receiving emails and accepting / declining / submitting from email links, and Discord DMs for a user with Discord notifications enabled. A four-team trade reached proposal email delivery for all recipients. These do not establish the remaining cross-team DM or ownership-mismatch cases.
5. Remaining manual staging check: send a multi-team trade with a cross-team transfer and an ownership mismatch; confirm the Review warning, proposal email and Discord DM content / delivery, and rendering on the existing Trade Review page. Use staging test accounts and Discord IDs; staging email uses an override, but Discord DMs can reach real users.
6. Staging's client API proxy shares a hostname with production; upstream Nginx routes by `Referer` and defaults to production for missing or unmatched referrers. Verify real browser requests reach staging before writes.
7. Verify a sampled browser-to-server-to-Oban/Ex trace for request email and Discord DM, safe correlation logs, and observable request and queue health in Grafana. A missing trace is not proof of missing instrumentation without checking sampling and ingestion.

## Resolved questions

1. **Procedure location:** use the nested `trades.builder.*` router (ADR 0004).
2. **Slack parity:** do not add Slack notifications in this builder pass (ADR 0004).
