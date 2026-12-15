# HanaMesh Usage

HanaMesh Usage shows which plugins you installed, opened, used or removed in DeepSeek Harness (DSH). You can see which records reached HanaMesh, which are waiting and which stayed on this device.

## Install

The HanaMesh desktop client comes with the suite. If you already added the suite to DSH, it includes Usage and Core alongside Market and Theme. Skip installation and open the Usage tab.

**Before first launch** — Core 0.6.1 turns recording on by default in a new configuration. Once Core registers the device, Usage can report activity before you link an account. This can include plugins already installed in the profile. See [What gets sent](#what-gets-sent).

Choose one npm command. Replace `web` with your DSH profile name in all commands.

**For a new setup**, install the suite.

```sh
dsh plugin --profile web add --save-exact @hanamesh/hanamesh@0.2.3
```

**If you installed Core separately** and need only the missing Usage component, run this instead.

```sh
dsh plugin --profile web add --save-exact @hanamesh/usage@0.5.2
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

Usage 0.5.2 declares DSH peers from 0.2.0-rc.2 through 0.3.x, excluding 0.4 prereleases. The suite above starts at DSH 0.2.2-rc.1. Use Node.js 24.13.1 or later in the 24.x line.

The standalone package does not install Core. Core supplies the HanaMesh tab area, device identity, recording preference and signatures. If installation reports missing peers and the tab is absent, check your DSH version and make sure Core and Usage are enabled in the same profile. Some events stay local, for example when the upload window has expired.

## What gets sent

Usage reads the reporting address from Core. The suite defaults to `api.hanamesh.com`. While recording is on, Usage checks upload settings and sends signed batches for a registered device.

- Each event includes a device ID, plugin reference, action, time, event ID, nonce and signature. It may also identify the source plugin and target app or session.
- A usage receipt can include the provider, model and call count. Related compute events can include the DSH channel, the linked use event ID and counts for input, output, cache and reasoning tokens.
- These event fields exclude prompts, replies, file contents and credentials. Local session summaries stay on this device.
- Reading server records and contributions uses signed requests that can include a device ID, time window or page cursor. Withdrawal sends a signed deletion request for this device.

## Links and license

[HanaMesh setup guide](https://market.hanamesh.com/en/connect) · [Usage 0.5.2 npm manifest](https://registry.npmjs.org/@hanamesh%2Fusage/0.5.2) · [MIT license](LICENSE)
