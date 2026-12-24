# dsh-claude-subscription

Use Claude models in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) with a Claude subscription.

<div align="center">
  <picture>
    <source
      media="(prefers-color-scheme: dark)"
      srcset="images/claude-account-usage-dark.png"
    >
    <img
      alt="The /claude-account card with a signed-in account and token expiry, and the /claude-usage card with 5-hour and weekly quota windows"
      src="images/claude-account-usage-light.png"
      width="754"
    >
  </picture>
</div>

> [!WARNING]
> This project is unofficial. It isn't affiliated with, endorsed by, or supported by Anthropic or DeepSeek Harness, and comes with no warranty, support, or liability.

## Installation

```sh
dsh plugin --profile web add https://github.com/apcamargo/dsh-claude-subscription.git
```

## Getting started

Sign in from any session:

```
/claude-login
```

The command opens an authorization link. Approve it to give the plugin access to your subscription.

### Using multiple accounts

Run `/claude-login` again to add accounts. Each gets its own model-picker group, labeled by email.

The command adds whichever account is signed in at [claude.ai](https://claude.ai/) in your browser. To add a different one, sign in to it first or open the link in a private window.

## Commands

| Command                           | What it does                                     |
| --------------------------------- | ------------------------------------------------ |
| `/claude-login [email]`           | Sign in, add an account, or refresh a credential |
| `/claude-login --account <route>` | Sign in again for one specific saved account     |
| `/claude-account [account]`       | Show the signed-in account and token expiry      |
| `/claude-usage [account]`         | Show quota usage and reset times                 |
| `/claude-logout [account\|--all]` | Sign out and delete the stored credentials       |

## Troubleshooting

### Claude sign-in expired or revoked

A failed turn names the account with an invalid Claude sign-in and tells you to run `/claude-login <email>`. The Models page marks the account **Sign-in required** and offers **Sign in again**. The composer indicator shows the same reminder. Signing in again restores the account without removing its models or other accounts.

## Usage indicator

When the selected model uses a subscription account, the composer shows a small Claude mark to the left of the model selector. The mark's fill drains as you use primary quota. Click it for quota details.

<div align="center">
  <picture>
    <source
      media="(prefers-color-scheme: dark)"
      srcset="images/claude-usage-indicator-dark.png"
    >
    <img
      alt="The composer's Claude mark with its quota panel open, showing 5-hour and weekly quota windows"
      src="images/claude-usage-indicator-light.png"
      width="424"
    >
  </picture>
</div>

## Models page

The "Claude subscription" section on Settings → Models lists each signed-in account and its model catalog. You can edit each account's model list there. If Claude refuses an account's refresh credential, the account gets a red **Sign-in required** chip and a **Sign in again** action. The warning stays across restarts. An access token that expires normally refreshes without it.

<div align="center">
  <picture>
    <source
      media="(prefers-color-scheme: dark)"
      srcset="images/claude-models-card-dark.png"
    >
    <img
      alt="The Claude subscription section of the Models page, showing an account, its plan, and model list state"
      src="images/claude-models-card-light.png"
      width="823"
    >
  </picture>
</div>

## Development

```sh
npm install
# Build lib/client.js and run unit tests
npm test
# Load the plugin through the real cordis runtime
npm run verify
# Rebuild after editing lib/client-app.js or lib/client-models.js
npm run build:client
# Regenerate README figures with local headless Chromium
npm run images
```

### DSH compatibility

[`compatibility.json`](compatibility.json) tracks tested DSH versions in `supported`, `previews`, and `latestTested`. `engines.dsh` and the `@deepseek-ai/dsh-*` peer dependencies list that exact union, not a range. New releases stay unsupported until added. The matching dev dependencies are pinned to `latestTested`.

After testing a new release:

```sh
node scripts/compatibility.mjs add 0.3.0-rc.4
npm install
npm test
npm run verify
```

`npm run compatibility` checks that `compatibility.json`, declared ranges, and pinned dev dependencies agree. `npm test` runs the same check via [`test/compatibility.test.mjs`](test/compatibility.test.mjs).
