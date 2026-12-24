# HanaMesh Usage

HanaMesh Usage shows which plugins you installed, opened, used or removed in DeepSeek Harness (DSH). You can see which records reached HanaMesh, which are waiting and which stayed on this device.

**Using Claude Code, Codex or Antigravity?** See the [agent plugin guide](agent/README.md). This page covers only DSH, including its recording switch and defaults. The agent plugin has its own consent step and does not upload activity by default.

## Install

The HanaMesh desktop client comes with the suite. If you already added the suite to DSH, it includes Usage and Core alongside Market and Theme. Skip installation and open the Usage tab.

**Before first launch** — Core turns recording on by default in a new configuration. After device registration, Usage can send activity to HanaMesh, including installation events for plugins already in this DSH profile. See [What gets sent](#what-gets-sent).

Choose one npm command. Replace `web` with your DSH profile name in all commands.

**For a new setup**, install the suite.

```sh
dsh plugin --profile web add @hanamesh/hanamesh
```

**If you installed Core separately** and need only the missing Usage component, run this instead.

```sh
dsh plugin --profile web add @hanamesh/usage
```

## Review activity or stop recording

1. Reopen the same profile. Select **HanaMesh** in the sidebar, then open **Usage**.
2. Open or use a plugin, then return to **Usage**. Check the counts for sent, waiting and local records. Open the local record details to see why an event stayed on this device.
3. To stop reporting, switch off **Record usage** and confirm. Usage clears its local event buffer and requests deletion of this device’s raw usage events from the server. If the server is unavailable, deletion may still be pending. Check the status before uninstalling.

## Remove

For a separate installation, remove just Usage.

```sh
dsh plugin --profile web remove @hanamesh/usage
```

If you installed the suite with the first command, you can leave it installed with recording off. To remove the entire suite, run the following command.

```sh
dsh plugin --profile web remove @hanamesh/hanamesh
```

Removing a package does not request deletion of server records.

## Compatibility and limits

Usage declares DSH peers from 0.2.0-rc.2 through 0.3.x, excluding 0.4 prereleases. The suite above starts at DSH 0.2.2-rc.1. Use Node.js 24.13.1 or later in the 24.x line.

The standalone package does not install Core. Without Core, Usage does not report anything and there is no Usage tab to view records. Core supplies the HanaMesh tab area, device identity, recording preference and signatures. If installation reports missing peers and the tab is absent, check your DSH version and make sure Core and Usage are enabled in the same profile. Some events stay local, for example when the upload window has expired.

## What gets sent

Usage reads the reporting address from Core. The suite defaults to `api.hanamesh.com`. While recording is on, Usage checks upload settings and sends signed batches for a registered device.

- Core registers the device first. Registration sends its public key, device name, operating system, chip type and client name. The desktop client also sends its version.
- Each event includes a device ID, plugin reference, action, time, event ID, nonce and signature. It may also identify the source plugin and target app or session.
- A usage receipt can include the provider, model and call count. Related compute events carry their own provider, model and call count. They can also include the DSH channel, the linked use event ID and counts for input, output, cache and reasoning tokens. From 0.5.3, they can include the smallest prompt size, in tokens, among the related requests. This is a number, not prompt text.
- These event fields exclude prompts, replies, file contents and credentials. Local session summaries stay on this device.
- Plugin error reports are off until you confirm their explanation on the Usage page, and need usage recording to be on. A report holds an error type, the step that failed, the DSH and HanaMesh versions, the system (Mac, Windows or Linux), the hour, a count and, when it is known, the plugin's catalog ID. It never holds error text, paths, repository addresses, commands or names. Repeats in one hour are one report, with at most 50 a day per device. Stopping ends reporting and deletes only what has not been sent. What was already uploaded is kept for 90 days; turn off usage recording or unlink the device to delete it sooner.
- Reading server records and contributions uses signed requests that can include a device ID, time window or page cursor. Withdrawal sends a signed deletion request for this device.

<details>
<summary>Development and testing</summary>

### Build and verify

Use the Node.js, pnpm and TypeScript versions declared by this repository.
Start with a fresh HOME, DSH_HOME, shared identity directory and package cache.
Run these checks from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm test
pnpm run test:contract
pnpm run test:mutations
pnpm run check
pnpm run test:detached
```

The contract tests build the target and use the packed Core fixtures pinned
in `package.json`. The runtime gets its Core service through Cordis.
The detached check uses an offline cache. Verify a normal archive separately
with `npm pack` and a clean consumer. To package the agent after building,
run `node tools/package-agent.mjs <core.tgz> <new-output-directory>`.

### Test in isolation

Use a clean environment, separate browser data and random free ports.
For a local loading check, set Core's `serverOrigin` and `websiteOrigin` to
`null`, set `allowSystemBrowser` to `false` and keep recording off.
Use an isolated local backend for delivery tests. Keep skipped backend
checks separate from fixture results.

Pass `--card` and `--run` to the integration scripts in `tools/int/` and
`tools/run-command-runtime.py`. Set `HANAMESH_RUNS_ROOT` to the isolated
runs directory when overriding HOME. Use a directory owned by the test
user outside DSH_HOME, with no symlinks escaping it. Supply the device ID,
observer ports and database container in `state/OBSERVER_INPUTS.json`
for `tools/int/live-check.py`.

### Interpret results

Load the client before the features under test so it can observe their
registration. Compare the authenticated `/api/hanamesh/usage/panel` response
with `/panel/remote` and `/panel/contributions` under the same API prefix.
A failed read leaves the remote count unknown. A valid local signature
alone cannot establish server acceptance. An unreadable inventory entry
keeps its previous state to avoid reporting a false uninstall.

Inspect `panel().policy` for query limits and local retention. Age-based
cleanup uses `sentAt` for terminal events and leaves pending events alone.
The server controls the upload window separately.

</details>

## Links and license

[HanaMesh setup guide](https://market.hanamesh.com/en/connect) · [Usage npm manifest](https://registry.npmjs.org/@hanamesh%2Fusage/latest) · [MIT license](LICENSE)
