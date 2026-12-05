# Repository Guidelines

## Project Structure & Module Organization
- `apps/packer-ui/`: Umi (React) frontend.
- `apps/packer-core/`: Tauri Rust core (`apps/packer-core/src-tauri/`).
- `apps/basic-server/`: Koa + TypeScript API server.
- `scripts/`: build helpers (e.g., `scripts/build-shell-macos.sh`).
- `templates/`: base app templates and assets.
- `docs/`: project notes and migration docs.

## Build, Test, and Development Commands
- `pnpm install`: install workspace dependencies.
- `pnpm dev`: run Turbo dev for UI + Tauri (`turbo run dev tauri:dev --parallel`).
- `pnpm build`: build all apps with Turbo.
- `cd apps/packer-ui && pnpm dev`: start Umi dev server (port 5173).
- `cd apps/packer-core/src-tauri && cargo tauri dev`: run Tauri backend.
- `cd apps/basic-server && pnpm dev`: run Koa API in watch mode.

## Coding Style & Naming Conventions
- TypeScript/JavaScript: 2-space indentation, camelCase for vars/functions, PascalCase for components.
- Rust: follow rustfmt defaults; keep functions small and purposeful.
- Keep filenames descriptive (e.g., `authController.ts`, `iconService.ts`).
- Stylesheets should use Less (e.g., `index.less`).

## Testing Guidelines
- No formal test framework configured.
- There is a manual script: `apps/basic-server/test-static.js`.
- App catalog home regression tests: `cd apps/basic-server && node --test tests/appCatalogHome.test.cjs` (mocked database/filesystem; covers homepage visibility, stable pagination, featured apps, administrator permissions, legacy updates and image cleanup; no live database writes).
- If you add tests, document how to run them in this file.
- App package upload/preview regression tests: `cd apps/basic-server && node --test tests/appPackageUpload.test.cjs` (real ZIP extraction, multipart upload and local HTTP preview, mocked catalog/auth; covers custom expireDays/default expiry/invalid values, immediate anonymous access, token/expiry checks, isolated directories and file boundaries; no live database writes).
- Member cloud space regression tests: `cd apps/basic-server && node --test tests/memberCloudSpace.test.cjs` (mocked MongoDB/auth plus real ZIP, multipart and local HTTP; covers account/key isolation, compatibility routes, concurrent 50MB reservations, quota, rollback, expiry cleanup, and preview revocation; no live database writes).
- My orders filtering/pagination tests: `cd apps/basic-server && node --test tests/memberOrdersList.test.cjs` (mocked database/auth; covers user isolation, order type/status filters, stable paging, legacy response compatibility and invalid queries; no live order writes).
- New-API recharge state-machine regression tests: `cd apps/basic-server && node --test tests/newApiRecharge.test.cjs` (mocked MongoDB/New-API boundaries; no live payments or balance updates).
- Member account-switch permission/session tests: `cd apps/basic-server && node --test tests/memberDebug.test.cjs` (mocked database; no live account login).
- Recharge order creation regression tests: `cd apps/basic-server && node --test tests/rechargeOrderCreation.test.cjs` (mocked database/WeChat; checks local-order-first ordering and failure/concurrent-callback handling).
- WeChat callback/recovery regression tests: `cd apps/basic-server && node --test tests/wechatPaymentConcurrency.test.cjs tests/wechatNotifyTransport.test.cjs` (mocked database/WeChat plus local HTTP requests; covers duplicate callbacks, payment/close races, lost notifications and retry responses).

- New-API managed-session tests: `cd apps/basic-server && node --test tests/newApiSession.test.cjs tests/newApiSessionStore.test.cjs` (mocked upstream/MongoDB; covers Bearer authentication, refresh rotation, restart reuse, encryption, process leases, concurrent 401 recovery, user/server isolation, legacy cookies and rate limits; no live account writes).
- New-API model alias regression tests: `cd apps/basic-server && node --test tests/newApiModelAliases.test.cjs` (local HTTP upstream and mocked database; covers administrator permissions, validation, concurrent saves, live configuration, key permissions, JSON and multipart requests, and streaming responses).

## API Response Rules (basic-server)
- All controller responses must be returned via `apps/basic-server/src/utils/tool.ts` helpers (`success`, `fail`, `error`, `wechatSuccess`, `wechatFail`).
- Do not set `ctx.status` in controllers; rely on the response body contract instead.
## API Routing Rules (basic-server)
- All backend API routes must start with `/api`.

## Commit & Pull Request Guidelines
- Git history is not available in this workspace; no commit convention detected.
- PRs should describe scope, list commands run, and include UI screenshots when changing `packer-ui`.

## Security & Configuration Tips
- Backend config is environment-driven (see `apps/basic-server` and `docs/` for Mongo/WeChat notes).
- Avoid committing secrets; use local `.env` files where needed.
