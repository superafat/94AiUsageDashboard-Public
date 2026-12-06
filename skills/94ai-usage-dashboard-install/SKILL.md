---
name: 94ai-usage-dashboard-install
description: Guide authorized self-hosted installation and safe diagnosis of 94AiUsageDashboard on macOS. Use for release verification, Firebase setup, Mac Companion sync or Web/PWA installation.
license: MIT
---

# Install 94AiUsageDashboard

The public release targeted by this skill is **v0.1.5**. Check the [official release](https://github.com/superafat/94AiUsageDashboard-Public/releases/tag/v0.1.5) before executing setup. Require an ordinary published release with the matching tag and source, plus the release assets `94AiUsageDashboard-v0.1.5.tar.gz` and `94AiUsageDashboard-v0.1.5.tar.gz.sha256`. Verify the archive against that checksum before opening it. Also require the published [MIT license](https://github.com/superafat/94AiUsageDashboard-Public/blob/v0.1.5/LICENSE) and [third-party notices](https://github.com/superafat/94AiUsageDashboard-Public/blob/v0.1.5/THIRD_PARTY_NOTICES.md). Stop if the release is unavailable, a draft, a prerelease, has mismatched provenance or checksum, or has unclear license terms. Do not substitute a branch snapshot or install a different version silently.

Read [AI_INSTALL.md at v0.1.5](https://github.com/superafat/94AiUsageDashboard-Public/blob/v0.1.5/AI_INSTALL.md) as the installation contract. Require macOS 15 or newer, Node 22, official OpenUsage, existing supported AI app sessions, and the user's own Firebase project. Present the project and effects before asking for approval. Setup opens Google login, syncs snapshots and may install a background LaunchAgent. Obtain explicit authorization before login, sync or background installation. Obtain separate authorization for cloud changes and confirm the exact Firebase project and deployment target.

- Use only user-provided Firebase **Web client** values. Create `.env.local` from the template only if it does not exist. Never read, dump, or replace an existing file wholesale. If scoped editing cannot protect unrelated values, stop and let the user enter the named fields.
- Never inspect Keychain, provider credentials or session files, browser cookies, raw local history or service-account material. Leave existing provider sign-ins and other installations alone.
- Do not enable billing, purchase services, call paid APIs, change repository visibility, deploy without authorization, or request, enable or consume a Reset Credit.
- Use only `npm run usage -- doctor --json` for install diagnostics. Report bounded check codes and next actions without paths, credential values or raw logs. Stop on an unknown schema, wrong project, missing prerequisites or any request that conflicts with these boundaries.

For a rehearsal, use localhost and a demo emulator with synthetic data. Skip real login, sync and service installation. A rehearsal verifies the workflow and safety decisions only.
