# Cloudflare Worker Builds — Single Git Source

## Decision

- GitHub `main` is the canonical source branch.
- Cloudflare Workers Builds remains the deployment controller. It already manages its own build authentication; do not create GitHub deployment tokens, GitHub secrets, repository variables, or GitHub Environments for this.
- GitHub Actions only validates the two Worker bundles. It never deploys.
- Each Worker keeps its own Wrangler config and existing runtime secrets. No runtime secret is copied, renamed, or added by this setup.

## Actual repository layout

Both Wrangler configs live at the repository root:

- Telegram source: `gateway/telegram-worker.mjs`
- Telegram config: `wrangler.telegram.jsonc`
- WhatsApp source: `gateway/cloudflare-worker.mjs`
- WhatsApp config: `wrangler.jsonc`

The Telegram config declares the staging environment name `hamzawe-telegram-gateway-staging`. The WhatsApp config declares `hamzawe-whatsapp-gateway`.

## Cloudflare Dashboard settings

Keep the existing Git repository connection for each Worker. Do not disconnect/reconnect it and do not create another token. In each Worker's **Settings → Builds** (or **Settings → Build**, depending on Dashboard layout), use the following settings.

### Telegram staging Worker

Worker: `hamzawe-telegram-gateway-staging`

| Setting | Value |
|---|---|
| Git repository | `hamza889951-lang/hamzawe` |
| Production branch | `main` |
| Root directory | `/` |
| Build command | Empty |
| Deploy command | `npx wrangler deploy --config wrangler.telegram.jsonc --env staging` |
| Preview builds | Disabled |
| Build watch paths / path includes | `gateway/telegram-worker.mjs`, `wrangler.telegram.jsonc` |

### WhatsApp production Worker

Worker: `hamzawe-whatsapp-gateway`

| Setting | Value |
|---|---|
| Git repository | `hamza889951-lang/hamzawe` |
| Production branch | `main` |
| Root directory | `/` |
| Build command | Empty |
| Deploy command | `npx wrangler deploy --config wrangler.jsonc` |
| Preview builds | Disabled |
| Build watch paths / path includes | `gateway/cloudflare-worker.mjs`, `wrangler.jsonc` |

These path filters mean each Worker builds only when its own entry point or Wrangler config changes. If a future change introduces a shared imported module, add that shared path to the relevant Worker watch list before merging that change.

**Production behavior:** once the WhatsApp Worker is configured this way, a merge to `main` that changes either WhatsApp path above will deploy that version to WhatsApp production. Do not apply that Dashboard change until the owner is comfortable with main-merge being the production release gate. If the current WhatsApp release process must remain manual, leave its existing Cloudflare Build settings unchanged for now; the repository changes in this PR do not deploy it.

## What GitHub Actions does

`.github/workflows/validate-cloudflare-workers.yml` runs syntax checks and Wrangler dry-runs on relevant PRs and on `main`. It has no deploy job and requires no Cloudflare credentials. A successful dry-run validates configuration/buildability; it does not prove a live deployment or end-to-end message delivery.

## What remains separate

- Telegram Hub configuration and Hub credentials remain where they are currently managed.
- Telegram Worker secrets remain on the Telegram Worker.
- WhatsApp Meta credentials and gateway secrets remain on the WhatsApp Worker.
- Apps Script sync/deployment remains separate and is not performed by Cloudflare.
- Do not change the unrelated `hamzawe` or `clinicb` Cloudflare Workers as part of this routing.

## Verification after Dashboard settings are saved

For each Worker, confirm in Cloudflare build history that:
1. the source branch is `main`;
2. the deploy command references the correct Wrangler config;
3. only the expected path changes trigger the build;
4. the deployed Worker name is the intended destination.

A GitHub validation success is not evidence that Cloudflare deployed a Worker.
