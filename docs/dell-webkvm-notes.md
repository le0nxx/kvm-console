# iDRAC9 Web KVM 逆向记录（分支 dell-web-kvm）

## 入口
- 虚拟控制台设置页：`https://<idrac>/restgui/index.html?<token>&vconsole`
- 启动按钮：`#iDRAC.VirtualConsole.link`（文本 "Start the Virtual Console"）
- 启动后弹窗：`https://<idrac>/restgui/vconsole/index.html`

## Viewer 连接
- WebSocket：`wss://<idrac>/vnc/vconsole?vck=<数字token>`
- Cookie：`-http-session-<随机后缀>=<hex>`
- 子协议：`binary`
- 帧格式：自定义封装（控制帧 + RFB），不是裸 RFB；只有部分帧内出现 `RFB 003.008`
- 启动弹窗建立 viewer 会话；直接在新视图加载 viewer URL 会一直停在 `Connecting Viewer...`
- 关闭弹窗后，用捕获的 Cookie 直接连 WS 仍可建立连接（Node ws 验证通过），说明会话在服务端仍有效

## 反向代理原型
- 本地 HTTP 代理转发 viewer 静态资源，WS `noServer` 升级转发到 wss，注入 Cookie，可加载 viewer 页面
- 但 viewer 仍在 `Connecting Viewer...`：
  - 需要确认 vck 是否由服务端 bootstrap 下发、是否与 Cookie 绑定
  - 需要把 viewer 内绝对 `wss://` 改写到本地代理
  - 需要处理 viewer 的 `RFB`/自定义帧转发（纯字节转发即可，但不能改包）

## 下一步
1. 抓取 viewer 首次 HTTP 响应中的 bootstrap（vck / 配置）
2. 在代理层重写 bootstrap 与 WebSocket 地址到本地
3. 内嵌代理页面到 WebContentsView，验证 canvas 出现且键鼠可用

## 2026-11-20 继续逆向

- Viewer 不读 URL 里的 vck；父页面通过 `postMessage({type:'VC_SESSION_DATA', VCSID, VCSID2, ip, kvmport})` 把会话交给 viewer。
- 通过包装 `window.open` 返回的窗口对象的 `postMessage`，可以截获该数据，例如：
  `{"type":"VC_SESSION_DATA","VCSID":"253174073174209100053219","VCSID2":"054056206141039074057193","ip":"192.168.8.251","kvmport":"443"}`
- 在独立 viewer 窗口里 `window.postMessage(sessionData, origin)` 后，viewer 会创建 canvas 并尝试连接，但服务端返回 `Alert: Login denied`。
- 工作正常的 popup viewer 的 WS：`wss://<ip>/vnc/vconsole?vck=<VCSID>`，首帧是自定义帧（`0xF7...`）再进入 `RFB 003.008`。
- 结论：VCSID 很可能与打开 viewer 的 popup/opener 绑定，或是一次性会话；需要继续比对 RFB 认证帧或让 postMessage 来自 opener。

## 2026-12-07 iDRAC 9 7.2.x（restgui SPA 重写）

- 新 SPA 启动后立即 `history.replaceState` 去掉 `?<token>`，地址栏只剩
  `https://<idrac>/restgui/`（登录后为 `/restgui/#/dashboard`）。
- XSRF token 仍在 `sessionStorage.authData` 的 `token` 字段；URL 里已取不到。
- 启动接口未变：`GET /sysmgmt/2015/server/vconsole`，响应 `Location` 形如
  `https://<ip>:<kvmport>/restgui/vconsole/index.html?ip=…&kvmport=…&title=…&VCSID=…&VCSID2=…`
- 控制台 WebSocket 也未变：`wss://<ip>:<kvmport>/vnc/vconsole?vck=<VCSID>`，
  服务端仍以 `0xF7 0xB3` 请求 `VCSID2`。
- 因此内嵌流程只需：从 `sessionStorage` 取 token 调启动接口，再按 `Location`
  里的 `ip` / `kvmport` 连接 WebSocket，不需要加载新的 `/restgui/vconsole` 页面。

## 2026-12-10 iDRAC9 6.10.80（经典 restgui）与 "Pop-ups were blocked"

- 6.x 仍是 AngularJS 经典界面（`restgui/js/main.js`），没有 `app-root`。
- 点「Start the Virtual Console」的流程：
  1. `commonservice.launchConsole()` → `GET /sysmgmt/2015/server/vconsole`
  2. 把 `VCSID` / `VCSID2` / `ip` / `kvmport` 写进 **sessionStorage**
  3. `window.open('https://<ip>/restgui/vconsole/index.html')`（URL 不带查询串）
  4. 返回 null 时弹出 `Popup_Blocker_Active`（就是「Pop-ups were blocked」）
- 查看器（`restgui/vconsole/main-es2015.*.js`）从 sessionStorage 读回这四项，再连
  `wss://<ip>:<kvmport>/vnc/vconsole?vck=<VCSID>`，服务端同样用 `0xF7 0xB3` 索取 key2。
- 因此不需要真的开弹窗：拒绝/替换 `window.open` 后，从 sessionStorage 取会话直接用
  自己的 noVNC 桥接即可。7.x 的 SPA 需要 Zone.js 兼容的取值方式，6.x 则是经典流程。

## iDRAC vconsole 控制帧（`0xF7`）与会话回收

厂商查看器把 RFB 和自家的控制帧混在同一个 WebSocket 里。控制帧有两种排布：

- 服务端 → 客户端：`F7 <sub>`，例如 `F7 B3` 索取 key2；
- 客户端 → 服务端：`F7 00 <sub>`。

从 `restgui/vconsole/main-es2015.*.js` 里抓到的客户端命令：

| 帧 | 含义 |
|---|---|
| `F7 00 F6` | 心跳，查看器每 20 秒发一次 |
| `F7 00 F9` | 窗口关闭（查看器关窗前先 sleep 500ms 再发） |
| `F7 00 F0/F1` | 启动项 / 电源操作 |
| `F7 00 F8` | USB 复位 |
| `F7 00 FA` | 更新像素格式 |
| `F7 00 FC` | canvas 失焦 |

**这解释了“连上了但一直黑屏”**：不发送 `F7 00 F9` 时，iDRAC 会认为该控制台会话仍然有效，把视频通道继续绑在旧连接上；之后新建的会话 WebSocket 能连上、也能协商像素格式，但收不到任何 `FramebufferUpdate`，面板表现为 connected 却全黑。发一次窗口关闭帧，下一个会话立刻恢复出画面（实测 R6625：连续 3 次重连每次都正常出画面；修复前只有进程重启后的第一次有画面）。

key2 回包同样确认：`F7 B3 + key2(ascii) + 8 个 0x00`。

## 2026-12-27 主题同步（不走按钮）

- 登录后实测 DOM：整个主题机制就是 `<html data-theme="light|dark" class="light-theme|dark-theme">`，页面样式随属性即时切换；主题偏好不在 `localStorage`/`sessionStorage`（翻转属性即可重绘）。
- 顶栏的 Light/Dark 切换按钮在静止 DOM 里**没有任何可识别标签**（tooltip 悬停时才生成），因此不要驱动按钮。
- 本软件在管理页就绪后、以及应用主题切换时，注入 `vendorThemeSyncScript` 直接写 `data-theme` + 主题类（保留无关类），只做一次性写入（不驻留 MutationObserver——观察者会在 SPA 引导期与其类名写入互相触发，实测把页面卡成黑屏几十秒），主题在登录完成后立刻同步一次并静默重试覆盖 SPA 启动期。
- 页面没有该约定（iBMC/浪潮旧固件等）时脚本返回 null，不做任何事。

## 2026-12-27 后台预热

- 会话启动时并行预热管理页（登录一并完成），点击「Web」时画面已在；每台 BMC 每次运行只预热一个网页会话，避免挤占 GUI 会话槽。缓存保持内存级（不落盘）。
- 加载期的窗格画面由 web 面板 preload 注入（`preload/web-loading.ts`）：主题色底 + 转圈 + 主机名，`load` 即自动移除；preload 早于解析器创建 `<html>`，因此用 MutationObserver 等根节点出现再挂载（直接挂会因 `documentElement` 为 null 抛错被吞）。
