# 同屏

用 Windows Chrome 共享屏幕、窗口或标签页，在另一台电脑或安卓平板上凭口令观看。接收端优先通过 Cloudflare Realtime SFU 观看低延迟视频。媒体网络受阻时，支持的浏览器会自动切换到本站的 HTTPS 网页线路，继续播放画面和已共享的声音。

**访问 [cast.thanejoss.com](https://cast.thanejoss.com)**

1. 在发送设备上选择「发送屏幕」。通道名称和观看口令都可选填。名称最多 32 个字符，会出现在接收端列表。自定义口令为 1–16 位数字，保留开头的零。名称留空会自动命名，口令留空会生成 8 位随机数字。
2. 点击「开始投屏」，在 Chrome 中选择共享来源，再把通道名和口令告诉对方。要分享声音，先打开声音开关，并在选择器中勾选来源音频。每条通道最多支持 5 台接收设备，采集目标为 1080p、30 帧。
3. 接收端选择通道，输入发送者提供的观看口令并点击「全屏观看」。升级前已开启的通道仍使用原口令。收到首帧时，如果浏览器仍允许本次点击触发全屏，播放器会请求系统全屏并隐藏导航栏。连接耗时较长时，点画面下方的「进入全屏」。部分安卓 App 的内置浏览器会保留系统栏，可点「用 Chrome 观看」，在 Chrome 中重新加入通道。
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

测试在本地 Workers 运行时中执行，SFU 和 TURN 请求使用测试服务。`npm run build` 先用 Vite 生成 `dist/client` 和 `dist/cast/wrangler.json`，再用 Wrangler 对生成的 Worker 和静态资源执行部署 dry-run。

## 架构与发布

- `public/index.html` 直接提供首页和角色入口。Vite 将接收端打包为兼容 Chromium 75 的脚本。常规投屏由发送端上传一路 WebRTC 音视频，再由 SFU 转发。
- `src/server/` 校验口令和会话权限、代办 SFU 信令。每个通道有独立的 Room Durable Object，Directory 维护在线目录。接收端通过口令验证后，Room 通知发送端在尝试 SFU 的同时准备短 WebM 片段。主线路确认出画、观众退出或预热到期都会释放该席位的预热需求。片段仅在 Room 内存保留数秒，只有已授权并切换到网页线路的席位可以读取。
- `SFU_APP_ID` 和 `SFU_APP_SECRET` 用于 SFU。已有部署应保留 `TURN_KEY_ID` 和 `TURN_KEY_SECRET` 两个 Worker secrets，供服务端撤销升级前签发的中继凭据。
- 在 Workers Logs 中筛选 `message = viewer_experience`，按失败页上的排查编号 `seatId` 查看首帧耗时、线路和解码状态。接收端从点击观看起计时，5 秒仍未显示首帧就上报；服务端也会从收到加入请求起独立计时。两端共用同一席位的严重日志标记。等待用户确认播放会记录手势状态，切线路和点播放都延续首次观看计时。查询 `severity = critical` 查看超时或最终故障，`stage = recovered` 表示随后确认出画。`decoder-stalled` 和 `decoder-resumed` 分别记录已缓冲画面的解码停顿与恢复。日志不含口令、令牌、媒体内容或 SDP。
- `wrangler.jsonc` 定义生产 Worker `cast`、正式域名和运行时绑定。`exports` 沿用两个已有 SQLite 类 `Room`、`Directory`，分别对应 `ROOMS` 和 `DIRECTORY`。[Durable Object 类声明](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)
- 功能分支通过中文 PR 合入 `main`。GitHub Actions 运行 `npm test` 和 `npm run build`。合入 `main` 后，Cloudflare Workers Builds 自动发布到生产环境。[GitHub CI](https://github.com/ThaneJoss/github-ci)

Realtime 按接收端出站流量计量。以平均 4 Mbps 计算，每台接收设备观看一小时约产生 1.8 GB 流量。[Realtime 定价](https://developers.cloudflare.com/realtime/sfu/platform/pricing/)

部署后可用 Chromium 与 Python Playwright 测试实际视频。命令会开启一个专用动态标签页作为共享来源，在两个独立的浏览器会话中检查错误口令、全屏、解码后的画面和结束通知，并关闭测试通道。

```sh
python -m pip install playwright
python tests/browser-smoke.py https://cast.thanejoss.com
```

也可在 GitHub Actions 中手动运行「线上投屏验收」。此工作流在 Windows 和 Linux 的 Chrome 上共享测试动画，另用固定版本的 Chromium 75 打开生产首页及两种角色入口，验证接收端能加载在线通道。

首页和接收页加载时会先请求本站的 ICE 配置并探测本地 WebRTC 能否收集连接地址。接收端可在加入时复用配置相同的已预热连接；实际媒体线路由通过口令验证后的协商和画面确认。点击「全屏观看」后满 3 秒还没有显示首帧，就在原席位启动 HTTPS 回退。明确发现媒体线路不可用时会提前切换。网页线路需要发送端支持 WebM 录制、接收端支持相应的 Media Source Extensions 编解码格式，常规采样上限为 1280×720、12 帧/秒。旧版发送端开启的通道继续通过 SFU 播放。

### 在 PR 显示 Cloudflare 构建状态

原生 PR 评论和提交检查由 Workers Builds 的 GitHub 集成提供。接入时授权 Cloudflare Workers & Pages GitHub App 访问 `ThaneJoss/cast`，将仓库连接至已有的 `cast` Worker，根目录选仓库根，生产分支选 `main`。配置好下述命令后启用非生产分支构建。Cloudflare 在构建触发后回报状态。Cloudflare 检查可作为普通状态显示，GitHub 合并规则无需调整。[GitHub 集成](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/) · [构建设置](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)

Cloudflare Workers Builds 的 Build command 使用 `npm test`。生产分支 `main` 的 Deploy command 使用 `npm run build && npm run deploy`，测试通过后构建并发布。PR 的非生产 Preview command 使用 `npm run build`，测试通过后构建并执行 dry-run，不发布。四项 SFU、TURN 密钥保留在 Worker 上。PR 构建环境缺少这些值时，Vite 会提示缺少密钥，打包和 dry-run 仍可完成。

Wrangler 4.169.1 的 `wrangler preview` 没有 dry-run。若控制台要求通过真实 Preview 命令才能启用该触发器，应在确认支持只构建的命令后再启用。上述 dry-run 仅验证打包，PR 不会获得可访问的 Preview URL。[分支构建](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/)
