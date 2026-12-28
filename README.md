# KVM Console

**多路网页 KVM 控制台 · Multi-session BMC KVM console**

把华为/超聚变 iBMC、戴尔 iDRAC、浪潮 ISBMC 的网页 KVM 收进一个窗口：网格/聚焦切换、快速连接、网段扫描、文本与按键广播、虚拟媒体、电源控制和统一的快捷键。

![主界面](docs/images/main-window.png)

---

## 为什么做这个

现场技术人员经常要同时面对几台、十几台刚下架或待上架的服务器：

- 每台机器开一个浏览器标签，登录页、KVM 弹窗、会话超时混在一起；
- 设备没有正式命名，做台账比修机器还麻烦；
- BMC 默认凭据、KVM 入口、虚拟介质入口各厂商都不一样。

KVM Console 用**连接历史 + 网段扫描**代替设备台账，不强制命名；打开应用就是上次的会话，关掉标签即释放 BMC 会话。

### 记录按什么识别

- **有序列号就认序列号**：同一个 IP 先后插过不同机器时，它们各自留一条记录，互不改名；
- 同一台机器换了 IP（DHCP 续租、换网口）会更新到原来那条记录，而不是新建一条；
- 机器报不出序列号时，退回**型号 + IP** 匹配（部分超微/白牌 BMC）；
- **保存的登录凭据跟着序列号走**：机器换了 IP，扫描到它时仍然显示「凭据：已保存」，连接会直接用那条记录里的非默认密码，不用重新输入；
- 扫描发现机器在新地址时，会顺手把记录里的地址也更新过去（不改变「最近使用」时间）；
- **地址换了机器时不会串味**：新机器的连接方式（网页/VNC、KVM 地址、VNC 端口）和凭据都按它自己来，旧机器的记录原样保留，绝不会拿旧机器的连接方式去连新机器；
- 扫描会从 BMC 的 Redfish `/redfish/v1` 读厂商、型号、序列号（浪潮/IEIT 把这些放在 OEM Public 段里，同样能认出来）；
- 历史、扫描结果、标签、窗格标题都按这个规则显示，所以同一个 IP 上的两条记录靠 SN 区分。

### 重连等于关掉窗格再打开

「重连」不是让旧页面重试，而是销毁当前会话、重新建一个：登录、取控制台会话、桥接画面都从头走一遍，和手动关标签再连完全一致。控制台掉线（BMC 重启、会话被抢）时的自动恢复走的也是这条路径。

### 自动登录与 iDRAC 会话

- 自动登录**核对输入框里真正的值与凭据是否一致**（不是只看非空），不一致就重新填一遍，不会把密码敲进用户名框；
- iDRAC 提示会话数已满（RAC0218）时，自动清掉旧会话再登录；第一次因页面还没加载完而失败，也会自动再来一次，不用手动重连；
- iDRAC 校验凭据时会转圈等待较久，这期间会继续等而不是直接判失败；
- **刚开机的 BMC 响应很慢时**（登录页的表单要等十几秒才渲染出来），会等表单出现再登录，不会把「还没有输入框」当成「已经登录」而停在登录页；
- 页面加载、注入样式这类步骤都有超时，慢速 BMC 不会把整个连接卡死；
- 连接因为这类临时原因失败时，会像手动点「重连」那样**自动重试**（4 秒、8 秒、15 秒，最多 3 次）；凭据错误、账号锁定这类问题不重试，避免越试越糟；
- 关掉窗格或重连时，会把这次登录开的 iDRAC 网页会话注销掉，不会越连越满。

## 功能

| 能力 | 说明 |
|---|---|
| 多路常驻 | 每个标签一个 BMC 会话，切换只改变可见性，不重新加载 |
| 网格 / 聚焦 | 单设备自动聚焦，按窗格数量自动匹配 2×2 / 3×2 / 3×3 / 4×3；支持方向键选择，选中窗格有蓝色外环 |
| 自动登录 | 按厂商识别登录页，自动填默认/历史凭据；失败转手动，不反复锁号 |
| 网段扫描 | ARP + TCP 443/80 + Redfish 身份 + 凭据验证（先试该 SN 已保存的登录，再试默认），结果逐台出现 |
| 快速连接 | 搜索历史与已打开会话；↑/↓ 选择、Enter 打开、Delete 删除 |
| 文本/按键 | 文本、预设（点击直接发送）、常用组合键，支持多目标 |
| CLI 终端 | 对勾选的多台 BMC 批量执行 `racadm` / `ipmitool` 命令，逐台输出结果 |
| 广播 | 将普通按键和 Shift 组合同步到勾选的目标，带目标选择 |
| 虚拟媒体 | 戴尔走 Redfish；华为/超聚变走 iBMC 网页本地上传 |
| 电源 | 开机/软关机/强制关机/软重启/强制重启/NMI，全部二次确认 |
| 重连/重置 | 按目标重连（等同关闭窗格重开，会话彻底重建）；重置会清除本机凭据、Cookie、VNC/许可缓存 |
| 下载 | 统一保存到 `下载/KVM-Console`；顶栏下载按钮常驻，圆形进度，点击打开下载管理 |
| 主题/语言 | 自动跟随系统明暗；中文/English 自动按系统语言选择 |
| 厂商页主题 | 管理网页自带明暗切换（如戴尔 iDRAC 9）时，跟随应用的日间/夜间模式 |

## 支持的设备

| 厂商 | 方式 |
|---|---|
| 华为 iBMC / 超聚变 iBMC | HTML5 KVM；JNLP 下载会被阻止 |
| 戴尔 iDRAC 7.x+ | 网页 KVM（viewer WebSocket 桥接 noVNC） |
| 戴尔 iDRAC 3.x/4.x | 旧 viewer 依赖独立弹窗，内嵌可能失败；可手动选择 VNC |
| 浪潮 ISBMC | 网页 KVM（按固件差异可能需要手动填 KVM 地址） |
| 通用 BMC | 通用登录 + KVM 入口识别 |

戴尔虚拟控制台/虚拟介质通常需要 **Enterprise 许可证**。华为/超聚变新固件首次登录可能强制改密，程序会把页面交给你手动处理。

戴尔的许可检查会看许可的 `Status.Health` 和绑定的服务标签：iDRAC 会把「为别的机器签发」的许可照样列在已安装里（标为 Critical），但虚拟控制台不会启动。遇到这种情况不会反复重连，而是直接提示原因并打开管理网页，方便在 iDRAC 里导入本机许可（也可以点窗格上的「导入许可」直接选 XML 文件）。

浪潮 / AMI 的 KVM 采用多会话共享：一台 BMC 上如果还有别的控制台会话（上次连接尚未超时、同事的浏览器），新会话默认只拿到只读权限。应用会自动申请完全权限（只读期间窗格标题显示「只读（正在申请控制权）」），并把固件的权限弹窗自动处理掉——「Slave Permission」回「部分权限」保住当前控制权，「Permission Requested」和「Status」提示自动关闭，只有提示会话已结束的才留给你看。

### 已适配机型与固件版本

第一张表是**拿到真机、控制台画面和键鼠都跑通**的组合；BIOS 版本取自开机自检画面或 Redfish `Systems/<id>.BiosVersion`。

| 厂商 | 机型 | BMC 固件 | BIOS | 控制台方式 |
|---|---|---|---|---|
| 戴尔 | PowerEdge R660 | iDRAC9 7.2.2.0 | 2.12.2 | 网页 vconsole（WebSocket 桥接 noVNC） |
| 戴尔 | PowerEdge R6625（16G） | iDRAC9 6.10.80.00（经典 UI） | 1.3.11 | 经典 restgui：自动登录后直接桥接 vconsole（无需点按弹窗） |
| 浪潮 | NF5280-A7-A0-R0-00 | 2.31.00 | 2.22.1285（Aptio Setup - AMI） | AMI H5Viewer（内嵌 `viewer.html`） |
| 浪潮 | NF5280-M7-A0-R0-00 | 新版 Web UI（Redfish 1.18） | 2.22.0057（ISBIOSv7） | 新版 SPA h5Viewer（内嵌 `#/console/h5Viewer`） |

下面这些机型接入并识别过，但没逐台记录 BIOS 版本，控制台入口按同厂商流程处理：

| 厂商 | 机型 | BMC 固件 | BIOS | 说明 |
|---|---|---|---|---|
| 戴尔 | PowerEdge T440 | iDRAC 7.00.00.185 | 2.29.2 | Redfish 已读取，控制台走 iDRAC9 网页 KVM 同一路径 |
| 戴尔 | PowerEdge R6625（第二台） | iDRAC9 6.10.80.00（经典 UI） | — | 同上，两台同时在线验证 |
| 戴尔 | PowerEdge R750 / R740 | — | — | 网页 KVM |
| 浪潮 | NF5280M6 | — | — | AMI 网页 KVM |
| 超聚变 | 2288H V6 | — | — | HTML5 KVM |
| 华为 | 2288H V5 | — | — | HTML5 KVM |

补全一行只需两条命令：

```bash
curl -sk -u <用户>:<密码> https://<BMC>/redfish/v1/Systems | jq -r '.Members[].@odata.id'
curl -sk -u <用户>:<密码> https://<BMC>/redfish/v1/Systems/<上一步的 id> | jq '{Model, BiosVersion}'
```

华为/超聚变把 `<id>` 换成 `Systems` 列表里返回的名字；BMC 自身的固件版本在 `Managers/<id>.FirmwareVersion`。浪潮老固件的 Redfish 可能不返回 `BiosVersion`，以开机画面的版本号为准。

## 安装

### Arch Linux

```bash
sudo pacman -U kvm-console-2.3.32-1-x86_64.pkg.tar.zst
kvm-console
```

包使用系统 Electron，安装体积很小。

### Windows

到 Releases 下载 `KVM-Console-*-win-x64-setup.exe`，或使用 portable 免安装版。

> Windows 包当前未签名，首次运行可能触发 SmartScreen。

### 从源码运行

```bash
npm install
npm start
```

演示模式（内置 9 台 mock BMC，不需要真实设备）：

```bash
npm run demo
```

## 默认快捷键

所有快捷键都可以在「设置 → 功能」里改绑。

| 动作 | 默认 |
|---|---|
| 连接 | `Ctrl+Shift+N` |
| 快速连接 | `Ctrl+Shift+T` |
| 扫描网段 | `Ctrl+Shift+S` |
| 重连 | `Ctrl+Shift+R` |
| 文本/快捷键 | `Ctrl+Shift+I` |
| CLI 终端 | `Ctrl+Shift+X` |
| 虚拟媒体 | `Ctrl+Shift+V` |
| 广播 | `Ctrl+Shift+B` |
| 电源 | `Ctrl+Shift+P` |
| 设置 | `Ctrl+Shift+Alt+S` |
| 上一个 / 下一个标签 | `Ctrl+Shift+←` / `Ctrl+Shift+→` |
| 关闭标签 | `Ctrl+Shift+W` |
| 聚焦 / 窗格切换 | `Ctrl+Shift+Space` |
| 退出 | `Ctrl+Q` |

快捷键只在应用前台生效，不会注册为系统全局热键。

## 使用说明

完整的安装、连接、扫描、媒体、电源和排障说明见：

- [使用文档](docs/USAGE.md)
- [HTML 版](docs/USAGE.html)

## CLI 终端

顶栏「终端」打开后，会沿用当前勾选的目标，选择 `racadm` 或 `ipmitool` 输入命令；命令逐台执行，输出按主机分段显示。

Windows 安装包已内置 `resources/tools/win/racadm.exe` 和 `ipmitool.exe`；Linux 开发环境使用系统 `racadm` / `ipmitool`。

## Windows 安装器

安装器使用 Inno Setup，可选择是否创建桌面/开始菜单快捷方式。构建见 [Windows 安装器](docs/WINDOWS-INSTALLER.md)。

## Windows 签名

开源项目可申请 SignPath 免费签名；也支持 PFX 和 Azure Trusted Signing。步骤见 [Windows 签名](docs/WINDOWS-SIGNING.md)。

## 数据与安全

- 连接历史：Linux `~/.config/kvm-console/`，Windows `%APPDATA%\kvm-console\`；
- 密码默认使用系统钥匙串加密；钥匙串不可用时降级保存并明确告警；
- 连接 BMC 会接受自签证书，这是为兼容厂商默认配置；
- 本工具面向**受控管理网络**，不要暴露到公网；
- 扫描会尝试每台最多 2 组默认凭据，可能触发账号锁定策略，使用前确认网络环境。

安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要在公开 Issue 中贴出地址、账号、Cookie 或 SN。

## 开发

```bash
npm install
npm run build     # TypeScript
npm start         # 正常启动
npm run demo      # 9 台 mock BMC
npm test          # node:test：布局、Range、Redfish、扫描、多语言
npm run lint      # ESLint（TS 主进程 + 渲染层 + 测试）
npm run check     # lint + test，提交前跑这个
npm run smoke     # 无头快速验证
```

TypeScript 开了 `noUnusedLocals` / `noUnusedParameters` / `noImplicitReturns`，
新增代码请保持 `npm run check` 无输出。

排障日志默认关闭（每条都会同步写盘，影响输入延迟），需要时用环境变量打开：

```bash
KVM_DEBUG=1 npm start            # 会话/快捷键轨迹 → debug.log、shortcut-debug.log
KVM_DEBUG_CONSOLE=1 npm start    # 另外记录 BMC 页面的 console 输出
KVM_DEBUG_VNC=1 npm start        # VNC 逐帧流量 → wire-debug.log
```

项目结构：

```
src/main/          Electron 主进程、会话、扫描、Redfish、媒体、存储
src/preload/       contextBridge API 与 KVM 页面快捷键捕获
src/renderer/      原生 HTML/CSS/JS UI、noVNC
test/              node:test 单元测试
packaging/arch/    Arch PKGBUILD
docs/              使用文档与设计笔记
```

多语言：界面文案以中文为准，英文由 `src/renderer/i18n.js` 里的词条表和模式规则渲染；主进程只发中文，翻译集中在渲染层。`npm run smoke` 会打印 `[i18n] untranslated ...`，列出英文界面里漏翻的文案。

构建安装包：

```bash
# Arch（先由脚本生成只含运行文件的源码包，再打包）
packaging/arch/make-src.sh
cd packaging/arch && makepkg -f

# Windows
npx electron-builder --win nsis portable
```

## 已知限制

- 厂商网页会随固件更新变化，登录/KVM 入口属于启发式识别；异常时可在连接页手填 KVM 地址；
- 戴尔 iDRAC 3.x 的旧 viewer 依赖独立弹窗，内嵌 Web KVM 可能失败；
- 同一 BMC 的 KVM 会话数有限，多人同时打开会互相踢下线；
- 虚拟媒体要求 BMC 能访问本机管理网 IP，注意防火墙；
- Windows 包未签名。

## 参与贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。提交前至少运行 `npm test` 和 `npm run demo`。

## 许可证

本项目使用 [MIT License](LICENSE)。

第三方组件：

- noVNC — MPL-2.0
- Electron — MIT
- ws — MIT

详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 致谢

- [noVNC](https://github.com/novnc/noVNC) 提供 RFB 渲染与输入；
- [Electron](https://github.com/electron/electron) 提供桌面运行时；
- 以及所有在真实机器上帮忙验证的同事。
