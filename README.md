# 🎄 圣诞德州扑克（局域网多人版）

一个开箱即用的 **局域网多人在线德州扑克** Web 程序：在电脑上启动服务，同一 Wi-Fi 下的手机 / 电脑用浏览器打开地址即可加入，无需注册、无需安装 App、无需公网服务器。

- 后端：Node.js（内置 `http` + [`ws`](https://www.npmjs.com/package/ws)），无数据库，房间数据保存在内存中
- 前端：原生 HTML / CSS / ES Module，**零构建**，自适应手机与桌面
- 引擎：完整的无限注德州扑克规则（盲注、单挑规则、最小加注、全下、边池、平分底池奇数筹码等）

---

## 🚀 快速开始

```bash
cd christmas
npm install      # 只有一个依赖：ws
npm start        # 默认监听 3000 端口；可用 PORT=8080 npm start 指定端口
```

启动后终端会打印本机与局域网地址，例如：

```
🎄 圣诞德州扑克 · 局域网牌桌已开张！

  本机访问：   http://localhost:3000
  局域网访问： http://192.168.1.23:3000
```

把 **局域网访问** 地址发给同一 Wi-Fi 下的朋友（或直接让他们扫/输入地址）：

1. 每人输入昵称（自动保存到浏览器）。
2. 任意一人填写房间设置，点击 **创建房间并落座**。
3. 其他人在左侧 **加入好友房间** 输入 4 位房间码，或在右侧牌局列表点击 **加入 / 观战**。
4. 房主点 **开始游戏** 开始发牌；每手结束后 7 秒自动进入下一手（房主也可点“立即下一手”）。

> 若其他设备打不开页面，请检查电脑防火墙是否允许 Node.js / 3000 端口入站，以及设备是否在同一网段。

---

## ✨ 功能特性

| 模块 | 说明 |
| --- | --- |
| 房间系统 | 4 位房间码、房间列表、加入 / 观战 / 入座、房主转移、空房间自动清理 |
| 德州扑克规则 | 2~9 人；庄家轮转、大小盲、单挑规则、翻牌前/翻牌/转牌/河牌、过牌/跟注/下注/加注/弃牌/全下 |
| 下注与底池 | 最小加注额、再加注、短码全下、边池拆分、平分底池、奇数筹码按庄家左手边优先分配 |
| 牌型评估 | 7 选 5 最佳牌型（皇家同花顺 ~ 高牌），中文牌型描述与踢脚比较 |
| 行动操作 | 滑块 + 数字输入 + 快捷按钮（最小加注 / ½ 池 / ⅔ 池 / 底池 / 全下）；键盘快捷键 `F` 弃牌、`空格`/`C` 过牌或跟注、`R` 加注 |
| 超时保护 | 每位玩家有限的行动时间，超时自动过牌（无需跟注时）或弃牌；掉线玩家宽限时间缩短为约 2.5 秒 |
| 淘汰机制 | 起始筹码可配置；**筹码输光后立即强制转为观战，本局不再返回牌桌**（同一浏览器也会被禁止再次入座/重新加入），房主若出局自动移交给仍有筹码的玩家 |
| 亮出底牌 | 每手结算后（无论摊牌还是弃牌获胜）都会**亮出所有参与玩家的底牌**（含已弃牌/出局的玩家），并尽量显示各自牌型 |
| 断线重连 | 座位会话保存在浏览器 `localStorage`，刷新页面 / 切后台 / 网络闪断后自动恢复原座位与底牌；已出局者重连后恢复为观战身份 |
| 双开保护 | 同一座位在另一个页面恢复时，旧页面会收到提示并退回大厅，不会互相抢座 |
| 观战模式 | 房间满员或想先看看时可选 **观战**；观战者拥有**上帝视角，任何阶段都能看到所有人的底牌**；普通观战者可随时“入座游戏”，本局已出局的观战者只能观战 |
| 聊天与记录 | 实时聊天（未读红点）、带颜色区分的牌局行动记录、翻牌/转牌/河牌与胜负日志 |
| 邀请分享 | 一键复制邀请链接（`http://主机:端口/#room=房间码`）或房间码；打开链接自动填好房间码。在主机上用 `localhost` 打开时，邀请链接会自动替换为服务端探测到的局域网地址 |
| 圣诞主题 | 松绿毛毡牌桌、金色描边、飘雪大厅、节日头像与配色，适配手机竖屏与桌面宽屏 |

---

## 🃏 玩法与规则细节

- **盲注**：创建房间时可选择盲注档位（5/10、10/20、25/50、50/100），起始筹码有 100 / 200 / 300 / 400 / 500 / 1,000 / 2,000 / 5,000 / 10,000 可选（至少为 2 倍大盲；选择更大盲注时，过小的筹码档位会自动禁用）。
- **庄家与盲注位**：庄家按钮每手顺时针轮转，跳过筹码为 0 的玩家；**单挑**时庄家即小盲，翻牌前先行动、翻牌后后行动。
- **行动顺序**：翻牌前从大盲左手边开始；翻牌后从庄家左手边第一位仍可行动的玩家开始。
- **最小加注**：加注到“当前下注 + 上一次完整加注额”；筹码不足时可以全下（不足额加注不会重置加注额）。没有其他可跟注玩家时不允许继续加注。
- **全下与边池**：按每位玩家（含已弃牌者）的实际投入分层计算主池与边池；无人能继续下注时自动发完公共牌并摊牌。
- **摊牌**：未弃牌玩家参与比牌，按最佳 5 张牌型比较；平局均分底池，余数筹码从庄家左手边起依次多发 1 枚。
- **结算亮牌**：每手结算后（无论是摊牌还是弃牌获胜）都会**亮出该手所有参与玩家的底牌**，已弃牌者显示“已弃牌 · 牌型”，出局者显示“已出局 · 牌型”，方便复盘。
- **观战上帝视角**：观战者（包括输光出局后强制转为观战的玩家）在任何时候都能看到所有玩家的底牌；座位上玩家进行中仍然只能看到自己的底牌，到结算时才全部亮出。
- **弃牌获胜**：只剩一名未弃牌玩家时立即结束；获胜者同样会在结算展示时亮出底牌。
- **淘汰（强制观战）**：筹码输光后立即转为观战身份，本局**不再返回牌桌**、不能重新买入 / 入座；出局者会保留在结算展示中（座位显示“已出局”）直到下一手开始前清理。房主若输光会自动把房主转给仍有筹码的玩家。同一浏览器（`localStorage` 里的 clientId）在本局也会被禁止重新加入为玩家；想重开一局请新建房间或换一个浏览器/无痕窗口（新身份）。
- **离开房间**：等待阶段立即释放座位并转移房主；牌局进行中离开会先自动弃牌、本手结束后释放座位。
- **超时**：无需跟注时超时自动过牌，需要跟注时超时自动弃牌；倒计时显示在行动者头像角标上，最后 10 秒变红。
- **自动下一手**：每手结束展示 7 秒后自动开始下一手；若不足 2 名有筹码的玩家，则回到等待状态，等待新玩家加入。所有有筹码的玩家都掉线时会停在结算界面，有人重连后继续。

---

## 🗂 项目结构

```
christmas/
├── server.js                # 启动入口：打印本机 / 局域网地址，优雅退出
├── package.json
├── src/
│   ├── engine.js            # 牌局引擎（纯逻辑状态机：座位、盲注、下注、边池、摊牌、超时）
│   └── server.js            # HTTP 静态资源 + /api/rooms + WebSocket 消息路由与定时器
├── shared/
│   ├── cards.js             # 牌面工具（服务端与浏览器共用）
│   └── evaluator.js         # 7 选 5 牌型评估与中文描述（服务端与浏览器共用）
├── public/
│   ├── index.html           # 大厅 + 牌桌页面
│   ├── style.css            # 圣诞主题样式与响应式布局
│   ├── app.js               # 浏览器端逻辑（WebSocket、渲染、交互、本地会话）
│   └── favicon.svg
└── test/
    ├── evaluator.test.js    # 牌型与比较测试
    ├── engine.test.js       # 规则引擎测试（含 80 手随机模拟筹码守恒）
    └── server.test.js       # HTTP + WebSocket 集成测试
```

---

## 🧪 测试

```bash
npm test
```

使用 Node.js 内置测试运行器（`node --test`），覆盖：

- 牌型识别、踢脚比较、7 选 5 最佳牌型
- 单挑 / 三人桌行动顺序、最小加注、再加注、全下、边池、平分底池与奇数筹码
- 弃牌结算、庄家轮转、中途离开、房主转移、超时自动操作、掉线宽限
- **淘汰强制观战**：输光后自动转为观战、房主转移、本局禁止重新入座/重新加入、新玩家补位、临时座位清理
- **结算亮牌**：摊牌与弃牌获胜都会亮出所有参与玩家（含弃牌者）的底牌与牌型
- **80 手随机模拟**：随机合法行动 + 淘汰补位下筹码守恒、底池与派彩一致、状态机不死锁
- HTTP 静态资源 / MIME / 目录穿越防护 / 房间列表接口
- WebSocket 全流程：创建 → 加入 → 开始 → 完整打完一手 → 下一手
- 断线重连、重复登录替换、观战入座、出局观战限制、离开、聊天与错误处理

---

## 🔌 通信协议（WebSocket JSON）

客户端 → 服务端：

| `type` | 字段 | 说明 |
| --- | --- | --- |
| `createRoom` | `name, roomName?, config, clientId?` | 创建房间并落座（`config`: `startingStack, smallBlind, bigBlind, maxPlayers, turnTime`） |
| `joinRoom` | `roomId, name, spectate?, clientId?` | 加入房间；`spectate: true` 为观战；本局已出局的 `clientId` 只能观战 |
| `resume` | `roomId, seatId, token, clientId?` | 断线后恢复原座位；若已出局则恢复为观战身份 |
| `sitDown` | `name?, clientId?` | 观战者入座（本局已出局者会被拒绝） |
| `start` | — | 房主开始游戏 / 立即开始下一手 |
| `action` | `action, raiseTo?` | `fold / check / call / raise`；`raiseTo` 表示“加注到”的本轮总下注 |
| `chat` | `text` | 发送聊天 |
| `leave` | — | 离开房间 |
| `ping` | — | 心跳 |

服务端 → 客户端：`joined`（座位 / 观战凭证）、`state`（座位上玩家进行中只看到自己的底牌、结算时亮出所有参与玩家底牌；观战者始终能看到所有人的底牌）、`busted`（筹码输光已强制转为观战）、`error`、`resumeFailed`、`replaced`、`left`。

---

## 🔍 检查端口与进程

**在 WSL / Linux 里：**

```bash
ss -ltnp | grep :3000                         # 查看 3000 端口被谁监听（无输出 = 没人监听）
ss -ltn | grep -q ':3000 ' && echo 已被占用 || echo 空闲   # 启动前检查端口是否空闲
ps -fp <PID>                                  # 查看 pid 对应的进程（例如 node server.js）
curl -s http://127.0.0.1:3000/api/health      # 检查服务是否正常（返回 {"ok":true,...}）
pkill -f "node server.js"                     # 停掉旧实例；或 kill <PID>
```

- 如果 `ss` 显示 `users:(("MainThread",pid=...))`，这是 Node 的线程名，用 `ps -fp <PID>` 就能看到是 `node server.js`。
- 若 3000 被占用（包括 WSL 镜像网络下被 Windows 侧程序 / 旧转发占用），本程序会自动顺延到 3001、3002…并打印“已自动改用 3001”；也可以 `PORT=8080 npm start` 指定端口。

**在 Windows（PowerShell / CMD）里：**

```powershell
netstat -ano | findstr :3000
Get-NetTCPConnection -LocalPort 3000 -State Listen
netsh interface portproxy show all            # 查看已配置的 WSL 端口转发
```

WSL2 默认会把 WSL 里的 `0.0.0.0:3000` 自动转发到 Windows 的 `127.0.0.1:3000`，所以 Windows 的 `netstat` 看到 `127.0.0.1:3000 LISTENING` 属于正常现象，但这**不代表**局域网里的手机能访问。

---

## 🪟 在 WSL 下运行

WSL2 的网络模式决定了手机能不能连进来。用 `wslinfo --networking-mode` 查看当前模式（`nat` 或 `mirrored`）：

- **`nat`（默认）**：WSL 有自己独立的虚拟网卡（常见为 `172.x.x.x`），位于 NAT 内网后面。
  - ✅ 这台 Windows 电脑的浏览器打开 `http://localhost:3000` 可以正常玩（已通过 WSL 的 localhost 转发）。
  - ✅ Windows 本机也可以访问 `http://172.x.x.x:3000`。
  - ❌ **同一 Wi-Fi 下的手机 / 其他电脑无法访问 `172.x.x.x`**，也无法访问 `http://<Windows 局域网 IP>:3000`（Windows 只在 `127.0.0.1` 上监听了转发）。
  - ⚠️ Windows 防火墙 / WSL Hyper-V 防火墙默认拦截入站；且 WSL 每次重启后 IP 可能变化。
  - 玩法、性能、WebSocket 本身没有影响，只是网络可达性问题。

### 方案 A（推荐）：WSL 镜像网络 mirrored

适用于 Windows 11 22H2+ 与较新版 WSL（`wsl --version` 为 2.x 即可）。WSL 与 Windows 共享网络接口，可以直接用 Windows 的局域网 IP 访问。

1. 在 Windows 用户目录新建/修改 `C:\Users\<用户名>\.wslconfig`：

   ```ini
   [wsl2]
   networkingMode=mirrored
   hostAddressLoopback=true
   ```

2. 在管理员 PowerShell 执行 `wsl --shutdown`，重新打开 WSL，再 `npm start`。
3. 用 `ipconfig` 查看 Windows 的 WLAN IPv4（如 `192.168.90.38`），手机浏览器打开 `http://192.168.90.38:3000`。
4. **放行防火墙（镜像网络必须做这一步）**：WSL 的 Hyper-V 防火墙默认入站是 `Block`，且 Wi-Fi 若被设为“公用”网络，Windows 防火墙也会拦截。用**管理员 PowerShell** 执行一次即可：

   ```powershell
   # 1) 允许局域网访问 WSL 的 3000 端口（WSL 的 VMCreatorId 固定为下面这个 GUID）
   New-NetFirewallHyperVRule -Name "ChristmasPoker3000" -DisplayName "Christmas Poker 3000 (WSL)" -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts 3000 -Action Allow

   # 2) Windows 防火墙放行入站 3000（Wi-Fi 为“公用”时 -Profile 用 Any）
   New-NetFirewallRule -DisplayName "Christmas Poker 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Any
   ```

   > 不想加单条规则时，官方也支持直接放开 WSL 全部入站：`Set-NetFirewallHyperVVMSetting -Name '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -DefaultInboundAction Allow`。
   > 这会放开所有端口，安全性不如单端口规则，建议只在可信的家庭网络临时使用。
   > 可用 `Get-NetFirewallHyperVVMSetting -PolicyStore ActiveStore` 查看当前状态（`LoopbackEnabled=True` 只保证 Windows↔WSL 的 localhost 互通，不代表局域网可访问）。
5. 验证：先在这台 Windows 电脑上访问 `http://localhost:3000/api/health`（应返回 `{"ok":true,...}`），再用手机打开 `http://192.168.90.38:3000`（换成你的 WLAN IP）。
   玩完可删除规则：

   ```powershell
   Remove-NetFirewallHyperVRule -Name "ChristmasPoker3000"
   Remove-NetFirewallRule -DisplayName "Christmas Poker 3000"
   ```

> **镜像模式的已知怪现象**：在部分 Windows 11 版本（如 Build 26300.x）+ WSL 2.6.x 上，**Windows 本机**访问 `http://<本机局域网IP>:3000` 可能超时，但 `http://localhost:3000` 正常、其他设备（手机）也能正常访问。这是 WSL 镜像网络的已知问题（microsoft/WSL#42345、#41137），不是程序或防火墙的问题。
>
> - Windows 本机直接用 `http://localhost:3000` 即可；手机用 `http://<WLAN IP>:3000`。
> - 如果本机也想用局域网 IP 访问，可在管理员 PowerShell 尝试社区修复脚本 [wsl-loopback-fix](https://github.com/fr1pp/wsl-loopback-fix)（添加两条不拦截任何流量的 WFP 过滤器，让 Windows 自己计算回环校验和，可撤销）：
>   `irm https://github.com/fr1pp/wsl-loopback-fix/releases/latest/download/wsl-loopback-fix.ps1 | iex`
> - 或执行 `wsl --update` 更新 WSL 后重试；也可以换回「方案 B：NAT + 端口转发」（最稳，不依赖镜像网络）。
> - 如果**手机也打不开**：先确认手机与电脑连的是同一个 Wi-Fi/SSID、路由器没开 AP 隔离；再临时退出 Clash/Mihomo 等 TUN 代理软件重试；仍不行建议直接用方案 B（NAT + 端口转发）。

### 方案 B（保持默认 NAT）：Windows 端口转发

在管理员 PowerShell 中执行（把 `$lanIp` 换成 Windows 实际 Wi-Fi IPv4，WSL 网卡名按 `ipconfig` 结果替换）：

```powershell
$wslIp = (wsl hostname -I).Trim().Split(' ')[0]
$lanIp = (Get-NetIPAddress -InterfaceAlias 'WLAN' -AddressFamily IPv4).IPAddress
netsh interface portproxy add v4tov4 listenaddress=$lanIp listenport=3000 connectaddress=$wslIp connectport=3000
New-NetFirewallRule -DisplayName "Christmas Poker 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Any
```

- 手机浏览器打开 `http://<lanIp>:3000`。
- 用 `netsh interface portproxy show all` 确认转发规则。
- 注意：`listenaddress` 用 Windows 的 Wi-Fi IP 而不是 `0.0.0.0`，避免与 WSL 自动占用的 `127.0.0.1:3000` 冲突。
- WSL 重启后 IP 可能变化，需要删除并重新添加转发（`netsh interface portproxy delete v4tov4 listenaddress=$lanIp listenport=3000`）。
- 家里临时玩完可删除防火墙规则：`Remove-NetFirewallRule -DisplayName "Christmas Poker 3000"`。

> 如果电脑上装了代理工具（Clash / Mihomo 等 TUN 网卡），请确认手机与 Windows 在同一个 Wi-Fi 网段，并使用真实 WLAN 网卡的 IP。程序启动时会自动忽略 `198.18.x.x` 这类代理虚拟网卡地址，把真实 Wi-Fi 地址（如 `http://192.168.90.38:3000`）排在列表第一位，也可以直接点牌桌里的「🔗 邀请」复制这个地址。

---

## ⚠️ 注意事项与已知边界

- **纯内存存储**：重启服务后房间与筹码会清空；不落盘、不做账号体系（适合家庭 / 朋友局）。
- **HTTP 明文**：默认用于可信局域网，未启用 HTTPS / 鉴权；请勿直接暴露到公网。
- **座位凭证**：重连依赖浏览器保存的随机 token，清除浏览器数据或更换浏览器后将无法回到原座位（可重新加入）。
- **出局身份**：淘汰记录绑定浏览器 `localStorage` 里的 `clientId`（属于防误操作，不是强身份验证）；清除站点数据或换浏览器 / 无痕窗口可以新身份重新入座。房主想整局重开，新建一个房间即可。
- **非法/未跟注加注**：实现了常规最小加注与全下规则；为简化，面对不足额全下加注时仍允许已行动玩家再次加注（线上平台对“是否重新开放加注”的细节规则略有差异）。
- **浏览器要求**：建议使用较新的 Chrome / Edge / Safari / Firefox；手机浏览器锁屏后连接可能被系统挂起，重新点亮页面会自动重连并回到座位。
- **默认端口**：3000；若被占用会自动尝试 3001、3002…，以终端实际打印的地址为准。
