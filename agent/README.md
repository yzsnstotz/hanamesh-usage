# HanaMesh Agent 0.4.4

## 0.4.4 升级说明 / Release notes

网站报错、断线或没有答复时，使用、安装和算力记录会留在本机，过一会儿自动重发，网站只记一次。旧版停在「未确认」的记录，升级后约半小时内开始补发，积得多的会更久。只补网站补报期内的（目前 30 天）；解绑或换过授权之前的记录不补。

请照安装说明在同一台电脑上一起更新 Claude Code、Codex 和 Antigravity 使用的 HanaMesh 插件。没更新的版本不会自动重发。

When the website returns an error, the connection drops or no answer arrives, use, install and compute records stay on this computer and are sent again later. The website counts each record once. Records an earlier version left as unconfirmed start going out within about half an hour of updating; a large backlog takes longer. Only records inside the website's backfill window (currently 30 days) are sent, and none from before an unlink or a new consent.

Update HanaMesh in Claude Code, Codex and Antigravity on the same computer by following the install guide. Earlier versions do not send records again.

## 安装和授权

通过Claude Code或Codex原生插件市场安装；Antigravity用`agy plugin install https://github.com/yzsnstotz/hanamesh-plugins/tree/main/plugins/hanamesh`安装（Antigravity不在会话里提示绑定，用hm-setup技能或hanamesh_status工具查看）。Codex须本人先Trust hooks。安装后默认在本机记录插件调用；固定Node运行时后台准备期间，只暂存最小插件调用标识、原时间和成败，就绪后处理，不丢弃这段调用。不会保存对话、原始命令、工具输入输出正文或凭据。

本机活动按服务端公开补报窗口保留（未知时不清理）。网站注册/登录后点击一次「同意并绑定」才上传，并补传窗口内历史；没有终端agree同意入口。可以用宿主插件管理禁用停止，撤回操作清除本机活动并等待远端提交屏障。

Codex远程插件按宿主的remote_plugin_id识别，任何版本均可归属，不校验版本、下载包指纹或文件内容。Gmail、Google Drive等连接器与其它插件一样记录ID和名字；是否收录以及归属哪个Hana由收录侧决定。客户端仅上传收录映射命中的活动，未收录信息留在本机。未知成败保持null，是否上报按后台现有设置。

Runtime包来自Node官方固定SHA，这是运行时完整性校验，与插件身份/版本无关。普通服务地址为api.hanamesh.com、market.hanamesh.com；测试与维护环境须完整显式覆盖。新证据/日志/tgz/proof只放HanaMesh docs的证据目录或R2 relay，产品仓库只留SHA和链接。

Agent 0.4.4 supports the same automatic preparation and local-only-before-website-consent behavior to macOS/Linux/Windows arm64/x64. POSIX uses the Perl readiness bridge; Windows uses native PowerShell and an OS file lease, with no Windows Perl dependency. Claude hooks and MCP use official Git Bash on Windows; Codex hooks use commandWindows.

Windows uses built-in Windows PowerShell 5.1 (`powershell.exe`); no PowerShell 7 installation is required. The fixed .NET Framework helper detects the native OS ISA through IsWow64Process2 even when Git Bash or the shell is emulated. Git for Windows is used by the declared Claude hooks and both MCP commands (待追认 as a package prerequisite).

## Local shortcuts

| Workflow | Claude Code | Codex |
| --- | --- | --- |
| Current device, reports and 30-day contributions | `/hanamesh:hanamesh` | `$hanamesh` |
| Search the plugin directory | `/hanamesh:hanamesh-search` | `$hanamesh-search` |
| View points | `/hanamesh:hanamesh-points` | `$hanamesh-points` |

Claude Code displays the unqualified names when the installed host supports short names and they are available. Codex also exposes the skills through its skill picker. The same local tools are available in supported desktop hosts. Installation links describe commands for the current host, and binding still uses the existing website confirmation.

Local unlink stops collection and clears the device credential after the existing Usage withdrawal is confirmed. The tool then returns a link to the website’s Account and Devices page, where the device and usage withdrawal status remain visible. An unconfirmed withdrawal leaves collection off and retains the credential for the existing withdrawal flow.

### 本机算力记录

网站同意且绑定后，插件在本机读取 Claude Code、Codex 的会话日志，以及 Antigravity 的会话数据库，只提取用量数字、模型、时间和归属去重用的标识。Claude Code、Codex 的会话日志还用来判断技能是否用成：记下的每个会话都会检查，不限于已识别到插件调用的会话。认不出日志格式时不计入，并在状态里说明。会话路径只保留本机。对话内容、文件、工具参数与结果不会被复制到使用记录或上传。上传的用量包括 token 数字、模型调用次数、模型服务商和型号名。纯聊天不产生算力记录。每个算力事件关联已确认接收的同回合插件使用，仍由现有 Core 能力签名；撤回时一并清理。
