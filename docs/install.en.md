# Installation and FAQ

[English](install.en.md) · [繁體中文](install-macos.md)

## Try the demo

Select **Try demo** on the signed-out landing page. It shows synthetic values and an unavailable state without sign-in. The demo never reads your provider accounts or Firebase.

## Set up your own dashboard

1. Download the exact version you intend to run from the [public releases](https://github.com/superafat/94AiUsageDashboard-Public/releases). Check the accompanying verification and license information. Development branches may contain unreleased changes.
2. On macOS 15 or newer, have Node.js 22, official OpenUsage and at least one supported AI tool already signed in. Prepare your own Firebase project with Google Authentication and Firestore.
3. In the downloaded release, follow its [AI installation contract](../AI_INSTALL.md). Confirm the Firebase project and which rules or Hosting changes you want before approving a deployment.
4. When you approve setup, Mac Companion can open Google sign-in, sync your quota to your Firebase, and install a background job on this Mac. Use the same Google account when opening your dashboard on another device.
5. Run `npm run usage -- doctor --json` for an installation status report. Keep your local configuration and credentials private.

## FAQ

**Why is a quota absent or stale?** The dashboard only shows values reported by a supported source. Check the sync status and the diagnostic action. Antigravity quota uses supported values from its official statusLine when configured. The dashboard does not import legacy Antigravity quota.

**What does the data cost?** The dashboard is MIT-licensed. Your Firebase limits and provider agreements still apply. The dashboard's estimated API-equivalent cost is separate from your provider bill.

**Where is my data?** Mac Companion writes quota snapshots and daily usage totals to your Firebase. Browser access uses Google Authentication with per-user Firestore rules. Private provider login material and raw sessions stay on the Mac.

**Can this reset my AI quota?** Setup and the demo do not use Reset Credits. A shown reset time estimates when to check for a new observation, and does not confirm a refill.

**How do I remove it?** Follow the [uninstall guide](uninstall.md) for the installed version before removing the folder. This lets you stop its background job and decide which Firebase data to retain.
