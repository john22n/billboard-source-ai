never push changes to main branch
never commit changes to main branch
always create a new branch and never skip the precommit hook

- Never add code comments or comment out code. Use descriptive names to make the intent clear.
- Before adding, importing, or testing a package, read the [deep module rules](./packages/README.md).

<!-- VERCEL BEST PRACTICES START -->

## Best practices for developing on Vercel

These defaults are optimized for AI coding agents (and humans) working on apps that deploy to Vercel.

- Treat Vercel Functions as stateless + ephemeral (no durable RAM/FS, no background daemons), use Blob or marketplace integrations for preserving state
- Edge Functions (standalone) are deprecated; prefer Vercel Functions
- Don't start new projects on Vercel KV/Postgres (both discontinued); use Marketplace Redis/Postgres instead
- Store secrets in Vercel Env Variables; not in git or `NEXT_PUBLIC_*`
- Provision Marketplace native integrations with `vercel integration add` (CI/agent-friendly)
- Sync env + project settings with `vercel env pull` / `vercel pull` when you need local/offline parity
- Use `waitUntil` for post-response work; avoid the deprecated Function `context` parameter
- Set Function regions near your primary data source; avoid cross-region DB/service roundtrips
- Tune Fluid Compute knobs (e.g., `maxDuration`, memory/CPU) for long I/O-heavy calls (LLMs, APIs)
- Use Runtime Cache for fast **regional** caching + tag invalidation (don't treat it as global KV)
- Use Cron Jobs for schedules; cron runs in UTC and triggers your production URL via HTTP GET
- Use Vercel Blob for uploads/media; Use Edge Config for small, globally-read config
- If Enable Deployment Protection is enabled, use a bypass secret to directly access them
- Add OpenTelemetry via `@vercel/otel` on Node; don't expect OTEL support on the Edge runtime
- Enable Web Analytics + Speed Insights early
- Call OpenAI directly using `OPENAI_API_KEY`. With AI SDK, pass a model instance from `@ai-sdk/openai` instead of a plain model string. Verify model IDs against OpenAI's model catalog.
- For durable agent loops or untrusted code: use Workflow (pause/resume/state) + Sandbox; use Vercel MCP for secure infra access

## Shadscan

Run `pnpm check:ui` when UI work begins and before committing. The pre-commit hook enforces the pinned scanner and score floor defined in `package.json`, failing on unassessed or partial coverage.

For preview rollout state and release gates, read `docs/nutshell-webhook-receiver.md`. For native Chrome/macOS notification validation, use `docs/native-notification-validation.md`; browser notification events alone do not prove a visible OS banner.

<!-- VERCEL BEST PRACTICES END -->

## Playwright

How tests get written

Write a failing test before the implementation. Commit the test first.
Unit tests live next to the file under test as <name>.test.ts and run with Vitest.
End-to-end tests live in tests/end-to-end/ and run with Playwright.
The starter Playwright suite is intentionally small. Later course labs add storage state, HAR replay, dossiers, accessibility, and visual coverage.
Playwright locator rules

getByRole first. getByLabel or getByText second. data-testid only when semantics genuinely don't exist.
Never use raw CSS or XPath selectors in specs.
Never use page.waitForTimeout or page.waitForLoadState('networkidle'). Use expect(locator).toBeVisible(), page.waitForResponse, or page.waitForRequest.
Do not fix a failing Playwright test by changing the assertion to match broken UI.

## testing

always close the app process when youre done testing
use Playwright to run UI validation instead of the chrome MCP
