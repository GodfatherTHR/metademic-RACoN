# RACoN Mobile App — Android & iOS Engineering Plan

**Status:** Detailed plan for building a production mobile app for RACoN.
**Companion systems:** RACoN web chat (`/chat`), public API (`/v1`), coordinator worker network, RACoN Desktop (Tauri), `racon-cli`.

---

## 1. Product definition

RACoN Mobile is the phone companion for the RACoN network: a fast, polished client to chat with network models, watch/join workers, use voice input/output, manage models, and receive push notifications when long tasks finish.

### Goals

1. **Chat anywhere** — stream answers from the RACoN network using the same routing as web/desktop (`racon`, `racon-single`, `racon-task`, `racon-agent`, or a specific installed model).
2. **Real account identity** — Google / Apple sign-in tied to the same `web_chat_users` account used by web chat and desktop, showing signed-in devices under one profile.
3. **Voice-first mobile UX** — mic recording → transcription → assistant thinking state → spoken reply with cached TTS audio (matching the web chat voice stage).
4. **Background awareness** — push notification when a long-running task or orchestration job finishes, even if the app is backgrounded.
5. **Manage RACoN from the phone** — view workers/owners, model catalog, usage, and account/API-key controls.
6. **Reuse the platform** — share TypeScript API clients, stream parsers, validation, design tokens, and copy with web/desktop instead of creating a separate backend.
7. **Safe distribution** — app-store compliant auth, privacy, account deletion, and no embedded secrets.

### Non-goals for v1

- Full on-device GGUF serving in the background (iOS forbids long-lived arbitrary background servers; Android background execution is heavily restricted).
- A mobile replacement for the operator admin console (read-only status/worker view is enough for v1).
- Desktop-class model management (`llama.cpp` downloads, GGUF import, service install) — move these to an optional "Advanced" screen later.
- Multi-user/team billing or subscriptions unless product decides to add plans.

### Target users

- Existing RACoN account owners who want their network in their pocket.
- People on Android/iOS who want to try RACoN without installing the desktop app.
- Operators checking worker status and long tasks while away from a PC.

---

## 2. Recommended technology stack

### Recommendation: React Native + TypeScript (Expo SDK with prebuild / dev client)

Why:

- The existing RACoN desktop UI (`apps/desktop`) and web UI (`chat/static`) are React + TypeScript; design tokens, API types, SSE parsing, and copy can be shared.
- Expo gives reliable native modules for secure storage, audio, notifications, files, and OAuth, while `expo prebuild`/`expo-dev-client` keeps native Android/iOS code accessible where needed.
- EAS Build/Submit provides a reproducible CI pipeline for both stores.
- One codebase for Android and iOS with platform-specific files where needed.

Alternative considered: Flutter (strong UI toolkit, but requires duplicating API/auth/stream code in Dart and rebuilding all shared web/desktop client logic). Use Flutter only if the team explicitly standardizes on Dart.

### Core libraries

| Concern | Choice |
| --- | --- |
| Framework | Expo SDK (latest stable) + React Native + TypeScript strict |
| Navigation | Expo Router (file-based, deep links built in) |
| Server state | TanStack Query (React Query) for API/cache/retries |
| Local UI state | Zustand or React Context for small session/UI state |
| Local storage | `expo-secure-store` for tokens; `expo-sqlite` or WatermelonDB for conversations/outbox |
| Streaming | `fetch` + `ReadableStream` SSE parser in shared TS (`@racon/api-client`) |
| Voice | `expo-audio` / `expo-av` for record/playback; server STT/TTS endpoints; optional platform speech recognition fallback |
| Push | `expo-notifications` + FCM (Android) and APNs (iOS) via backend relay |
| Auth | Native Google Sign-In + Sign in with Apple; RACoN mobile session tokens |
| Files | `expo-document-picker`, `expo-image-picker` |
| Animations | `react-native-reanimated` + `moti` or built-in Animated; respect Reduce Motion |
| Icons | `lucide-react-native` (same icon family as desktop) |
| Testing | Jest + React Native Testing Library; Maestro or Detox E2E; contract tests in shared package |
| Telemetry | Sentry (crash/error) + optional privacy-respecting analytics; opt-in only |
| Build/Release | EAS Build + EAS Submit; GitHub Actions optional |

### Monorepo layout

```text
apps/
  desktop/                 existing Tauri app
  cli/                     existing CLI/worker
  mobile/                  NEW Expo app
packages/
  racon-api-client/        NEW shared TypeScript client (SSE, API errors, types)
  racon-ui-tokens/         NEW shared colors/spacing/typography tokens
  racon-contracts/         NEW zod schemas for API/chat/voice payloads
```

Only extract shared code that is actually reused; do not move existing desktop code just for symmetry.

---

## 3. Backend work required before mobile launch

The existing RACoN backend already provides most of the model surface:

- `POST /v1/chat/completions` (OpenAI-compatible, streaming/non-streaming)
- `POST /v1/completions` (legacy)
- `GET /v1/models`, `GET /v1/models/{model}`
- `GET /v1/me` (key metadata + one-active-key policy)
- Web chat auth (`/chat/api/auth/google/start|callback`), profile API keys (`/chat/api/profile/keys`)
- Desktop device authorization (`/chat/api/auth/device/*`, `/chat/device`)
- Web chat conversations/messages/memory and voice routes

### Important architecture constraint: one active API key per user

RACoN enforces **one active API key per RACoN account** for the public inference API. This is a deliberate security policy and must remain true.

If mobile sign-in used the existing desktop device flow and created an API key, it would **revoke the key on the user's desktop/CLI** every time they signed in on a phone — unacceptable UX.

**Solution:** mobile uses its own **account session tokens**, not the public inference API key.

- Mobile login creates/refreshes a `mobile_session` bound to the account and device.
- Mobile requests call mobile-aware RACoN endpoints (or send the mobile session token as `Authorization: Bearer rm_...`); the server authenticates the account and executes inference internally.
- The public `rk_...` inference key remains a single active key per user, created/rotated only from Profile/Desktop when the user explicitly needs third-party API access.
- If the user wants to call the public API from another app/game, they rotate the one `rk_` key in Profile; mobile does not automatically rotate it.

### New backend capability: mobile auth

Preferred: native Google/Apple authentication on device + server-side token verification.

1. Add OAuth client IDs:
   - Google Cloud: Android OAuth client (package `org.metademic.racon` + release SHA-1), iOS OAuth client (bundle id `org.metademic.racon`), and web client (existing).
   - Apple Developer: Sign in with Apple service ID/key for iOS; App Store guideline 4.8 requires an equivalent privacy-preserving login option when Google sign-in is offered.
2. Mobile gets Google ID token / Apple identity token on-device.
3. `POST /chat/api/auth/mobile/google` or `/apple` on the chat service verifies the token server-side (Google certs / Apple JWKS), creates/links the `web_chat_users` row by verified email, and issues:
   - short-lived access token `rm_...` (for example 30–60 minutes, hashed in PostgreSQL),
   - long-lived rotating refresh token (hashed, device-bound, revocable).
4. `POST /chat/api/auth/mobile/refresh` rotates refresh token; `POST /chat/api/auth/mobile/logout` revokes session/device; `GET /chat/api/auth/mobile/session` returns user/device info.
5. Store sessions in new PostgreSQL table `web_chat_mobile_sessions`:
   - `id`, `user_id`, `device_id`, `platform` (`android|ios`), `app_version`, `device_name`,
   - `access_token_hash`, `access_expires_at`,
   - `refresh_token_hash`, `refresh_expires_at`, `last_seen_at`, `revoked_at`,
   - optional `push_token_id`.
6. Keep desktop `web_chat_desktop_devices` separate; account settings can list both desktop and mobile devices.

Fallback for MVP speed: reuse RACoN web chat session cookies via an in-app browser login and cookie persistence, then migrate to native Google/Apple login. Native is strongly preferred for store compliance and UX.

### New backend capability: mobile API facade

Add mobile-safe endpoints (or let `/v1` and `/chat/api/*` accept mobile session tokens) so the mobile app does not need the admin/client token:

| Endpoint | Purpose |
| --- | --- |
| `GET /chat/api/mobile/bootstrap` | User, network availability, feature flags, models summary |
| `GET /chat/api/mobile/models` | Full catalog + installed/worker models (reuses existing catalog service) |
| `POST /chat/api/mobile/chat` | Streaming chat using account session (same pipeline as `/chat/api/chat` or `/v1/chat/completions`) |
| `GET/POST/DELETE /chat/api/mobile/conversations` | Conversation history sync |
| `POST /chat/api/mobile/voice/transcribe` | Audio upload → text (reuse voice service) |
| `POST /chat/api/mobile/voice/speak` | Text → cached TTS audio |
| `POST /chat/api/mobile/devices/register` | Register FCM/APNs push token |
| `POST /chat/api/mobile/devices/unregister` | Unregister token on logout |
| `GET /chat/api/mobile/usage` | Per-account request/task usage summary |
| `GET /api/v1/mobile/network` | Read-only worker/model availability (account-authenticated) |
| `DELETE /chat/api/mobile/account` | Account deletion flow required by Apple/Google |

Do not expose admin endpoints or operator tokens to mobile.

### Push notification relay

App stores require FCM/APNs; do not ship server credentials in the app.

- New PostgreSQL tables:
  - `mobile_devices` (`id`, `user_id`, `platform`, `push_token`, `push_token_type`, `app_version`, `created_at`, `last_seen_at`, `revoked_at`),
  - `push_outbox` (`id`, `user_id`, `device_id`, `title`, `body`, `data_json`, `status`, `attempts`, `created_at`, `sent_at`, `error`).
- Backend worker (same process as chat or a small separate service) drains `push_outbox`:
  - Android: FCM HTTP v1 using a service account JSON stored server-side only.
  - iOS: APNs HTTP/2 provider token (`.p8` key stored server-side only).
- Notification triggers v1:
  - long orchestration job/task completed, failed, or cancelled;
  - worker went offline/online if user opted in;
  - desktop app update available (optional, mobile may only notify its own app updates if managed).
- Payload rules: no prompt text or sensitive content in notification body by default; use generic titles ("Your RACoN task finished") and route deep link `racon://jobs/<id>` / `racon://chat/<conversation_id>`.
- Respect platform notification permission; ask after first meaningful action, not at first launch.

### Voice backend

Reuse the existing server STT/TTS pipeline from web chat:

- `faster-whisper-small` for STT; `neutts-mini-1` for TTS; existing server cache avoids regenerating identical audio.
- Mobile uploads compressed audio (`m4a`/`webm`/`wav`; decide supported formats) with size/duration limits.
- TTS response returns audio URL/bytes plus cache key; mobile caches locally in `expo-file-system` keyed by normalized text+voice+model.
- Handle no-voice-worker fallback (server local voice runtime) and iOS silent-switch/audio session interruptions.
- Add server-side audio retention policy: delete raw recordings after transcription unless user saves them.

### Database migrations

Add PostgreSQL tables/columns via the existing SQLAlchemy/chat DB migration pattern (same as `web_chat_device_auth` / `web_chat_desktop_devices`):

- `web_chat_mobile_sessions`
- `mobile_devices`
- `push_outbox`
- optional `web_chat_user_settings` (theme, voice auto-speak, notification prefs)
- indexes on `user_id`, `refresh_token_hash`, `push_token`, `status`.

---

## 4. Mobile app information architecture

### Navigation (Expo Router tabs)

1. **Home** — network status, recent conversations, quick prompt, "new chat", active job cards.
2. **Chat** — conversation list + streaming chat detail with voice stage.
3. **Models** — catalog with All / Low / Medium / High / Voice filters, search, installed/available state; model detail sheet with Pull/Import disabled or handled server-side.
4. **Network** — read-only worker list/status, owner labels (if permitted by product/privacy policy), online/offline, serving models, jobs and progress.
5. **Settings** — account (Google/Apple signed-in), devices/sessions, voice settings, notifications, theme, privacy, sign out, delete account, app version/update check.

### Primary user flows

#### A. First launch / onboarding

1. Welcome screen with concise value proposition and privacy note.
2. Continue with Google / Continue with Apple.
3. Optional notification permission prompt (explain value first).
4. Land on Home with model/network status.

#### B. Chat with streaming

1. Pick model (`racon` default; show quick chips for available worker models).
2. Send text or hold/tap mic to record.
3. Stream response tokens into a message bubble, show thinking indicator (animated three-dot / shimmer) before first token.
4. Stop generation button cancels fetch/AbortController and server task cancellation if applicable.
5. Retry / copy / share / regenerate actions.

#### C. Voice turn

1. Tap mic → permission check → recording state with waveform/timer → stop.
2. Transcribing state → user message appears.
3. Thinking state → answer streams.
4. If auto-speak enabled, synthesize/play answer; button toggles Speak → Replay; cached audio never regenerated.
5. Handle background interruptions (phone call, app backgrounding): stop recording safely, cancel TTS focus.

#### D. Models

1. Fetch `/chat/api/mobile/models` with pull-to-refresh and cached snapshot.
2. Filter/search; show tier badges and installed/worker availability.
3. Open model detail; show context, params, quantization, size, runtime, license.
4. Pull action (if enabled for mobile) starts server-side download on selected worker/coordinator with progress; otherwise show “Available on network” and allow selecting for chat.
5. Guard against large downloads over cellular with Wi-Fi preference prompt.

#### E. Network & jobs

1. Network status card (online workers, free slots, serving models).
2. Worker list with OS, models, heartbeat age, trust state, owner display name/email only if product allows signed-in account visibility.
3. Active job progress cards; tapping opens job detail; push notification deep links here.
4. No approve/revoke controls in v1 (operator-only); link to web admin if needed.

#### F. Account & devices

1. Profile card with avatar/name/email.
2. Linked devices list (desktop/mobile, platform, last seen, revoke).
3. API key policy card: one active key per account, link to web Profile to rotate; never rotate automatically on mobile login.
4. Sign out revokes mobile session and unregisters push token.
5. Delete account: confirmation, server deletes user/sessions/devices/chats/memory per retention policy.

---

## 5. Visual design system

Use the existing RACoN desktop/web visual language (dark navy paper, `#07111b` background, `#4da6ff` accent, teal/green status tokens, mono metadata) translated to mobile tokens.

- **Typography:** system sans (SF Pro / Roboto) for UI; mono for model ids, keys, endpoints, timestamps.
- **Spacing:** 4/8/12/16/24/32 scale; touch targets ≥44px iOS / 48dp Android.
- **Cards:** subtle 1px borders, 8–12px radius, no heavy shadows on dark surfaces.
- **Motion:** 150–220ms transitions; shimmer/skeleton loaders; respect Reduce Motion; avoid infinite decorative animation while offline.
- **Status:** color + text/icon (never color alone) for online/offline/approved/pending/error.
- **Accessibility:** VoiceOver/TalkBack labels, dynamic type support, contrast checks, focus order, keyboard/switch control for iPad/Android tablets.
- **Dark/light:** ship dark first (matches RACoN); add system light theme if product wants; tokens ready.

---

## 6. Shared API client package (`packages/racon-api-client`)

Build a pure TypeScript package shared by mobile (and later web/desktop):

### Responsibilities

- Base URL and environment config (`RACON_ENV=production|staging|local`).
- Typed fetch wrapper with timeout, AbortSignal, JSON errors matching OpenAI error shape.
- SSE parser supporting multi-line `data:` frames, CRLF normalization, `[DONE]`, reconnect/backoff guidance, cancellation.
- Auth abstraction:
  - `MobileSessionAuth` (access token + refresh-on-401 with single-flight refresh).
  - `InferenceKeyAuth` (`rk_...`) for CLI/tools.
- Endpoints: bootstrap, models, chat stream/non-stream, conversations, voice, devices, usage.
- Zod runtime validation at boundaries (server response schema drift catches bugs early).
- Request ID propagation: generate `X-Request-Id`, log it with errors for support.

### Streaming contract tests

Share test fixtures against a real local RACoN server (or recorded SSE fixtures) to ensure:
- chat delta frames parse identically on web/desktop/mobile;
- tool-call chunks don't corrupt text content;
- cancellation closes the connection and stops UI updates;
- 401 triggers refresh once, 429 exposes Retry-After, 503 shows "no worker available" state.

---

## 7. Local data, offline behavior, and sync

- Store conversations/messages in SQLite with the same IDs as server.
- Optimistic user message + streaming assistant placeholder; reconcile by server message id.
- Outbox for failed sends; retry when network returns; never auto-resend a message that was already partially streamed unless server dedupes by idempotency key.
- Cache model catalog and network snapshot with timestamps; show "last updated" when offline.
- Clear local data on sign out; encrypted storage for tokens (Keychain/Keystore via SecureStore).
- Attachment cache with size caps and LRU eviction.
- Background fetch is best-effort only; push is the reliable wake-up mechanism.

---

## 8. On-device inference (optional phase)

RACoN Mobile v1 should be network-first: the phone is a client, not a worker. Later, add an opt-in "Run a local model" mode using a llama.cpp binding (`llama.rn` or custom Expo module) for:

- offline chat with a tiny model (SmolLM2-360M, Qwen3.5-0.8B quantized);
- optional participation as a mobile worker only while the app is foregrounded and charging.

Constraints and rules:

- iOS does not allow indefinite background compute/HTTP servers; never promise 24/7 mobile serving.
- Android may use a foreground service with explicit persistent notification and battery/thermal limits; still opt-in.
- Check RAM, thermal state, battery level, and free storage before loading; unload on memory warning.
- Ship model size/quantization guidance and explicit Wi-Fi-only download defaults.
- Keep this behind a feature flag and do not block v1 launch on it.

---

## 9. Security, privacy, and store compliance

### Security

- Tokens only in iOS Keychain / Android Keystore-backed SecureStore; never AsyncStorage.
- Short-lived access tokens; rotating refresh tokens; revoke all on password/account compromise.
- TLS only; consider certificate pinning only with a robust rotation strategy.
- Do not embed admin/client tokens, provider keys, or push service credentials in the app.
- Do not log prompts, audio, or tokens; redact `Authorization` and `rk_`/`rm_` strings in crash reports.
- Rate limit mobile session chat server-side per account/device; reuse abuse protections.
- Validate deep links (`racon://...`) before navigation; never accept arbitrary auth redirects.
- Webviews (if any for admin/docs) must block navigation to untrusted hosts and open external links in system browser.

### Privacy / compliance

- **Apple App Store:**
  - Provide Sign in with Apple when offering Google sign-in (Guideline 4.8).
  - Account deletion must be possible in-app (Guideline 5.1.1(v)).
  - Privacy manifest (`PrivacyInfo.xcprivacy`), App Privacy answers for data collected.
  - AI-generated content/UGC: moderation/reporting policy, age rating, terms acceptance.
- **Google Play:**
  - Data safety form, account deletion URL/in-app flow.
  - Microphone permission disclosure and in-context rationale.
  - Notifications permission and handling on Android 13+.
  - New personal developer accounts must meet Play testing requirements before production rollout.
- No medical/financial/credential data in RACoN network prompts; show privacy note in onboarding and settings.

---

## 10. Voice implementation details

1. Use `expo-audio` for recording; request permission on first mic use.
2. Recording constraints: mono, 16 kHz or 44.1 kHz, compressed m4a/aac (or wav fallback); cap duration (for example 60s) and size.
3. Upload multipart to `/chat/api/mobile/voice/transcribe`; show upload + transcription progress.
4. On success append transcription as the user message and send chat request.
5. TTS cache key = normalized text + voice + language + model; server returns cached audio when available; app caches file locally and uses Replay rather than re-requesting.
6. Audio focus:
   - pause playback on phone call/headphones disconnect;
   - duck/mute other audio as appropriate;
   - request record permission with clear rationale;
   - stop playback before starting a new recording.
7. Mobile motion: thinking animation + speaking wave; respect Reduce Motion; disable auto-speak if device silent mode is on (configurable).

---

## 11. Push notifications and background jobs

### Flow

1. App requests permission; obtains FCM token (Android) or APNs device token (iOS) via Expo Notifications.
2. Registers token with backend (`/chat/api/mobile/devices/register`), tied to mobile session/account.
3. When a long RACoN job finishes/fails, backend inserts into `push_outbox`.
4. Relay sends FCM/APNs; payload includes `job_id`/`conversation_id`, not sensitive prompt text.
5. App opens deep link; fetches job/conversation via authenticated API.
6. On logout/refresh, unregister/update token.

### Delivery rules

- Deduplicate by device token + job id/event id.
- Retry with exponential backoff; drop tokens on FCM `UNREGISTERED`/APNs `410`.
- Never block job completion on push delivery; outbox relay is asynchronous.
- Add operator configuration via environment variables; secrets stay server-side.

---

## 12. API/session contracts for mobile

### Mobile auth endpoints (proposed exact shapes)

```http
POST /chat/api/auth/mobile/google
Content-Type: application/json

{
  "id_token": "<Google ID token>",
  "device_id": "<stable install UUID>",
  "device_name": "Sadi's Pixel",
  "platform": "android",
  "app_version": "1.0.0"
}
```

Response:

```json
{
  "access_token": "rm_...",
  "access_expires_in": 3600,
  "refresh_token": "rr_...",
  "refresh_expires_in": 2592000,
  "user": {"id": "...", "email": "...", "display_name": "...", "avatar_url": "..."}
}
```

`POST /chat/api/auth/mobile/apple` mirrors the shape with `identity_token`, `authorization_code`, `nonce`.

`POST /chat/api/auth/mobile/refresh` takes `refresh_token` + `device_id` and rotates both tokens.
`POST /chat/api/auth/mobile/logout` revokes current device session and push token.

### Inference for mobile sessions

Option A (recommended): mobile endpoints call internal inference pipeline directly with account identity, avoiding exposing `rk_` keys to the device.

Option B: server accepts `rm_` access tokens on `/v1/*` and maps them to the user account internally (rate limit per user/device). Either way, public API keys stay one-active-per-user and are never rotated by mobile login.

### Response/error conventions

- JSON errors use `{ "error": { "message", "code", "type", "param" } }`.
- Streaming uses SSE `data:` JSON frames ending with `data: [DONE]`.
- Include `X-RACoN-Request-Id`; mobile logs it with localized generic error messages.

---

## 13. Testing and QA

### Automated

- **Unit:** shared API client SSE parser, token refresh single-flight, retry/backoff, cache keys, zod schemas.
- **Component:** chat bubbles, streaming states, voice stage, model filters, permission-denied screens, accessibility labels.
- **Integration:** mobile client against local RACoN staging server:
  - sign-in token exchange (mock Google/Apple verifier in tests),
  - chat stream + cancel,
  - history sync,
  - model list/catalog full count,
  - voice upload + cached TTS,
  - push device registration.
- **E2E (Maestro/Detox):** onboarding → sign in (test auth) → chat stream → voice mock → model detail → account deletion.
- **Contract regression:** Pin RACoN API response shapes; fail build if backend changes break mobile parsing (shared tests in CI).
- **Performance:** cold start, scroll FPS on mid-range Android, memory during streaming/audio, large conversation rendering (virtualized list).
- **Accessibility:** VoiceOver/TalkBack pass; dynamic type; contrast; touch targets.

### Manual device matrix

- Android: low/mid/high RAM devices, Android 10–15, gesture navigation, dark mode, notification permission behavior, background/foreground transitions.
- iOS: SE-class small screen, notch/Dynamic Island, iOS 16–18, silent switch, audio interruptions, backgrounding during stream, TestFlight review.

---

## 14. Build, CI/CD, and release process

### Environments

- `development`: local server / tunnel.
- `staging`: staging API host, staging Google/Apple OAuth credentials, staging push keys.
- `production`: `https://racon.metademic.org`.

Never mix credentials; store signing keys/secrets in EAS secrets or CI secret storage.

### CI/CD

1. **PR checks:** TypeScript, ESLint, unit tests, shared API package tests, backend contract tests.
2. **Preview builds:** EAS Build internal distribution (Android APK/AAB + iOS simulator/TestFlight).
3. **Release:**
   - bump version/build number;
   - Android: build AAB, upload to Play internal testing track;
   - iOS: build archive, upload to TestFlight;
   - smoke test on both tracks;
   - promote to production with staged rollout.
4. **Backend deploy:** mobile endpoints and migrations deployed *before* mobile release; ensure backward compatibility for older app versions.
5. **Rollback:** backend flags can disable mobile voice/push/on-device features; store release rollback via staged rollout halt.

### Signing prerequisites

- Android: upload keystore, Play Console app listing, data safety, content rating.
- iOS: Apple Developer Program, App ID/bundle id, provisioning profiles, App Store Connect listing, privacy policy URL, support URL, Sign in with Apple, APNs key, TestFlight.

---

## 15. Phased roadmap and acceptance criteria

### Phase 0 — Backend contracts and staging

- Mobile session tables/endpoints, Google/Apple token verification in staging, mobile API facade, push outbox schema, migrations.
- Acceptance: automated tests verify login/refresh/revoke, one-user API-key policy untouched, chat streaming, full catalog, voice cache, device registration.

### Phase 1 — MVP app (TestFlight / Play internal)

- Onboarding + Google/Apple auth; Home; streaming Chat; Models catalog; Settings/account/sign-out/delete account; push registration.
- Acceptance: E2E happy paths on Android + iOS; no secrets in bundle; account deletion works; crash-free internal session; voice stage optional if server ready.

### Phase 2 — Voice and network polish

- Full voice turn (record → transcribe → think → stream → speak/replay cache), audio interruptions, mobile motion/touch polish.
- Network/jobs screen, push notifications for job completion, deep links.
- Acceptance: voice loop works on Wi-Fi/cellular; cached replay does not call TTS again; push opens correct job/conversation.

### Phase 3 — Power features

- Read-only worker ownership/status, conversation search, attachments/PDF RAG upload, model pull controls (with Wi-Fi guard), offline cache/outbox, optional on-device tiny-model mode behind flag.
- Acceptance: offline reading/cached conversations; attachments upload and answer grounded; no background battery drain regressions.

### Phase 4 — Store launch

- Store metadata, screenshots, privacy/Terms, accessibility audit, load/performance testing, staged rollout monitoring.
- Acceptance: App Store and Play approvals; production crash-free and API error rate within SLO; rollback plan exercised.

---

## 16. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Mobile sign-in rotates desktop API key | Use mobile session tokens; keep one `rk_` key per user untouched by mobile login |
| App Store rejects Google-only login | Add Sign in with Apple in Phase 1 |
| Account deletion requirement missed | Build in-app delete flow + server endpoint before first store submission |
| Mobile API key exposed in bundle | Never embed secrets; mobile uses session tokens; public `rk_` keys are user-created and stored only in secure storage when explicitly entered |
| Voice TTS re-generated repeatedly | Server cache + local file cache + Replay button; normalized cache keys |
| Push tokens stale / duplicated | Dedup outbox, prune on FCM/APNs invalid-token responses, unregister on logout |
| SSE streams fail on flaky cellular | Reconnect/resume policy, keepalive frames, clear partial-output UX, retry guidance |
| On-device inference drains battery | Optional flag, foreground-only, thermals/battery gates, tiny models, Wi-Fi defaults |
| Privacy leak in notifications | Generic notification body; no prompt content; deep link fetches data after auth |
| Backend changes break older apps | Version mobile API contract; keep response additive; contract tests |
| Store account testing requirements | Start internal testing early; prepare test accounts and reviewer notes |

---

## 17. Definition of done for RACoN Mobile v1

- [ ] Android + iOS apps installed via Play internal track and TestFlight.
- [ ] Google + Apple sign-in, refresh, logout, device management, in-app account deletion.
- [ ] One active public API key per user remains enforced; mobile does not rotate it.
- [ ] Streaming chat with stop/retry; full model catalog (41+ models) loads correctly.
- [ ] Voice input → transcript → streamed answer → cached TTS replay works with mobile motion/UX polish.
- [ ] Network status and active jobs visible; push notification opens correct deep link.
- [ ] Shared API client tested against staging and production contracts; no secrets in app package.
- [ ] Accessibility, privacy manifest/data safety, store listings, and rollback/feature flags ready.
- [ ] Documentation updated: mobile README, build/release guide, backend mobile endpoints guide, support/privacy links.
