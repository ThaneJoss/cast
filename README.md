# 映渡

用 Windows Chrome 共享屏幕、窗口或标签页，在另一台电脑或平板上凭口令观看。发送端上传一路 WebRTC 媒体，Cloudflare Realtime SFU 为每个接收端转发。双方可以使用不同网络。

**访问 [cast.thanejoss.com](https://cast.thanejoss.com)**

1. 在发送设备上选择「发送屏幕」。通道名称和观看密码都可选填。名称最多 32 个字符，会出现在接收端列表；密码为 6–64 个字符，区分大小写，并保留首尾空格。留空的名称将自动分配，留空的密码将生成 8 位随机数字。
2. 点击「开始投屏」，在 Chrome 中选择共享来源，再把通道名和密码告诉对方。要分享声音，先打开声音开关，并在选择器中勾选来源音频。每条通道最多支持 5 台接收设备，采集目标为 1080p、30 帧。
3. 接收端选择通道，输入密码并点击「全屏观看」。网页会铺满屏幕，显示连接进度直至收到画面。触屏设备可点「进入全屏」进入系统全屏。桌面浏览器在点击仍有效时会自动进入系统全屏，也可手动进入。
4. 发送端可以从网页或浏览器的共享栏结束投屏。结束时通道下线，观看凭据失效。意外断线通过最长 60 秒的租约清理。

## 运行与验证

需要 Node.js 24.22 或更高的 24.x 版本。安装依赖后，将开发专用的 Realtime SFU 应用凭据填入本地的 `.dev.vars`。

```sh
npm ci
cp .dev.vars.example .dev.vars
npm run dev
```

本机可以从 localhost 打开开发地址。远端访问屏幕采集需要 HTTPS。

```sh
npm test
npm run build
```

测试在本地 Workers 运行时中执行，SFU 请求使用可控的测试服务。生产构建会同时检查 Worker、Durable Object 绑定与静态资源的部署产物。

### 浏览器版本与分支

`main` 面向 Chrome 和 Edge 116 及以上版本，`compat/webview-75` 同时支持 Android 8 上的 WebView 75。两个分支共享通道鉴权、媒体协商、播放流程和 Worker，`package.json` 中的 `#browser/*` 为测试和构建选择对应的浏览器适配目录。

共用功能通过中文 PR 合入 `main`，再由兼容分支合并 `origin/main` 同步更新。旧内核的运行时适配、构建目标和专项验收在兼容分支维护。GitHub Actions 运行测试及构建检查。[共享 CI 工作流](https://github.com/ThaneJoss/github-ci)

## 架构与发布

- `public/index.html` 直接提供首页和角色入口。Vite 将 `app.js` 和 `src/client/` 中的模块打包为浏览器脚本。媒体通过 WebRTC 传入 SFU，再转发给已获准的接收端。
- `src/server/` 校验口令和会话权限、代办 SFU 信令。每个通道有独立的 Room Durable Object，Directory 维护已上线通道的目录。网站不录制或保存媒体。
- `SFU_APP_ID` 和 `SFU_APP_SECRET` 用于 SFU。`TURN_KEY_ID` 和 `TURN_KEY_SECRET` 来自该投屏服务专用的 Cloudflare Realtime TURN key，均配置为 Worker secrets。验证口令并分配接收席位后，服务端才向该接收端发放临时中继凭据。缺少 TURN 配置的本地环境可以使用直连。
- 服务端接受已加入接收端上报的连接、首帧、需要手动播放、进入原生全屏和故障状态，在 Worker 日志中以 `viewer_playback` 记录。字段仅包含限定的阶段、连接状态、候选类型、协议以及是否收到或解码视频等布尔值。

### 发布正式站

`cast.thanejoss.com` 的唯一发布来源是 [`compat/webview-75` 分支](https://github.com/ThaneJoss/cast/tree/compat/webview-75)。维护者在已授权的 Cloudflare 环境中按以下步骤手动发布。

```sh
git switch compat/webview-75
git pull --ff-only origin compat/webview-75
npm ci
npm test && npm run deploy
```

`npm run deploy` 会先从当前检出的源码重新构建并执行部署预检，然后上传本次生成的产物。

如果在 Cloudflare Workers 控制台手动连接 GitHub，请将生产分支设为 `compat/webview-75`，构建命令设为 `npm ci && npm test`，部署命令设为 `npm run deploy`。

Realtime 按接收端出站流量计量。以平均 4 Mbps 计算，每台接收设备观看一小时约产生 1.8 GB 流量。[Realtime 定价](https://developers.cloudflare.com/realtime/sfu/platform/pricing/)

部署后可用 Chromium 与 Python Playwright 测试实际视频。命令会开启一个专用动态标签页作为共享来源，在两个独立的浏览器会话中检查错误口令、全屏、解码后的画面和结束通知，并关闭测试通道。

```sh
python -m pip install playwright
python tests/browser-smoke.py https://cast.thanejoss.com
```

也可在 `main` 手动运行 GitHub Actions 的「线上投屏验收」，用 Windows 和 Linux 的 Chrome 访问已发布的网站并共享测试动画。兼容分支还会用固定版本的 Chromium 75 检验该分支构建的首页、发送端与接收端。

接收端可以直连 SFU，也可以通过 TURN 中继，包括走 TCP 443 的 TLS 连接。中继凭据有效期为 4 小时，需要继续使用时可重新加入通道。发送端仍需要能直接连通 SFU。
