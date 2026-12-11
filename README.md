# AI Tutor

面向儿童日常陪伴与学习的本机 AI 伙伴。孩子可以与鲸鱼伙伴小澜或机器人小宇说话、编故事、问问题、一起创作或分享一天的经历；家长查看真实陪伴记录；教师使用独立的教学与设备工具。

当前版本是 **Windows 本机应用**，不是公共云端服务。界面采用“鲸之湾”设计：配色取自小澜的女仆装（海军蓝、珍珠白与香槟金），配合浅海场景、半透明磨砂玻璃面板和悬浮底部导航，支持中英文、键盘操作、减少动态效果与减少透明度。

## 产品体验

### 孩子

- 首页以陪伴伙伴为中心：默认是 Live2D 风格的鲸鱼伙伴小澜，也可一键切换机器人小宇；伙伴具有待机、聆听、思考、说话和互动动作。
- 开始对话后仍停留在伙伴场景，按住说话、松开转写，确认后再发送。
- 活动包括互动故事、好奇问答、创意与语言游戏、经历与感受表达。
- 首页、活动和成长记录通过底部任务栏切换，不展示模型参数或诊断后台。
- 支持 WebXR 的头显可以从语音页进入 VR 或 MR 房间，与小澜面对面说话（原型，见[在头显里陪伴](#在头显里陪伴vr--mr-原型)）。

### 家长

- 查看最近陪伴片段、孩子原话和明确保存的陪伴偏好。
- 调整引导方式、阅读表达与朗读语速。
- 管理当前孩子的数据与隐私。
- 摘要 API 使用固定白名单，不向家长端投射内部目标、设备状态或技术证据。

### 教师

独立教师工具保留学习者档案、模块确认、观察报告、实验、活动历史、记忆纠正和设备诊断。模拟数据空间与真实记录相互隔离。

## 多模态与语音

- 教学文字可使用 Kimi Code CLI 或显式配置的 DeepSeek Flash，不在请求失败后静默更换供应商。
- 本地 Whisper 负责语音识别；播报可以使用本机 Windows SAPI。
- 可选 Qwen2.5-Omni-7B-GPTQ-Int4 已完成真实文字、图片、音频输入及文字、语音输出验证。模型权重不随仓库分发，基础安装不会自动启动 Omni。
- Omni 教学请求使用完整结构化回复、Rust 校验和本地分段，不依赖不稳定的逐行 JSON 输出。
- 摄像头图片只会在用户明确点击“看看这个”时提交当前一帧；模型没有设备执行权限。
- 人脸检测只用于本地视觉互动，不识别身份，不根据表情推断儿童情绪，也不以此控制设备。

## 隐私与安全边界

- 服务仅监听 `127.0.0.1`，页面与 API 使用本机认证和来源检查。
- 默认不保存原始视频、人脸裁剪或原始录音。
- 教学文字及必要上下文会发送到当前选择的远程教学服务。
- 启用 Omni 并明确提交图片时，当前画面会交给本机 Omni 服务处理；不会因此持续上传视频。
- 学习记录保存在本机 `runtime/data/`，真实与模拟档案使用独立 SQLite 数据库。
- 物理云台默认关闭。软件状态、模拟事件或设备回执不会被冒充为实体运动验收。

## 快速开始

### 环境

- Windows x64
- Rust、MSVC C++ 生成工具和 Windows SDK
- Kimi Code CLI 的正常登录，或另行配置的 DeepSeek Flash
- 麦克风、摄像头均为可选

安装与构建需要 PowerShell 和本机编译工具；运行安装后的应用不需要 Node、npm 或前端开发服务器。新机器需要检查 `.cargo/config.toml` 中的工具路径。

### 克隆

```bash
git clone https://github.com/heeh02/AI-Tutor.git
cd AI-Tutor
```

### 安装

双击 `Install AI Tutor.cmd`，或运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-rust.ps1
```

安装脚本会下载并校验固定版本的模型和原生依赖，构建 Rust 与 WebAssembly，暂存更新后再正常停止旧服务。失败时会恢复已替换的程序文件，不覆盖学习记录、凭证或本地策略。

源码仓库不包含模型权重、编译产物或 `bin/*.exe`，首次克隆后必须运行安装脚本。

### 启动与停止

- 双击 `Start AI Tutor.cmd` 打开经过本机认证的页面。
- 在教师工具中创建或选择匿名档案，然后回到首页开始陪伴。
- 双击 `Stop AI Tutor.cmd` 停止本机服务并释放设备；只关闭浏览器不会停止后台服务。

临时认证链接不要转发给他人。

### 在头显里陪伴（VR / MR 原型）

语音页可以进入沉浸式的“鲸之湾”：小澜站在面前的珍珠甲板上，转身看向孩子，说话时口型同步；身旁的浮动卡片显示她的回复、实时转写和待确认文字，并提供发送、停止与退出。按住手柄扳机（或在任意处捏合手指）说话，松开后与页面一样先转写、确认再发送。支持透视的头显还可以选择“小澜来我房间”，在自己的房间里见到她。

PICO（以及 Quest 等基于 Android 的头显）通过 USB 打开：

1. 在电脑上启动 AI Tutor。
2. 在头显中开启开发者模式和 USB 调试，用数据线连接电脑，并在头显里允许这台电脑调试；电脑需安装 Android SDK Platform-Tools（`adb`）。
3. 运行：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/open-on-headset.ps1
   ```

4. 在头显浏览器打开的语音页中选择“在 VR 里陪伴”或“小澜来我房间”。

脚本通过 `adb reverse` 把头显自己的 localhost 映射到电脑，服务仍只监听 `127.0.0.1`；本次启动的登录链接只经 USB 交给头显浏览器，不会打印。每次重启 AI Tutor 后需重新运行。WebXR 只在安全上下文中可用，请不要改用局域网 IP 访问。电脑浏览器若检测到可用的 WebXR 设备，语音页也会显示同一入口。

当前限制：录音与播报仍使用电脑的麦克风和扬声器；房间只镜像语音页、复用页面的按钮规则，不新增后端接口，也不会自动打开麦克风、摄像头或云台。尚未在 PICO 实机上验收；目前只在模拟的 Quest 3（IWER）中完成了进入、按住扳机录音转写、瞄准卡片发送和退出的端到端检查。

## 构建与测试

```powershell
# 后端及集成测试
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-rust.ps1 test --locked -p ai-tutor

# 界面测试
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-rust.ps1 test --locked -p tutor-ui --target-dir target/ui

# Omni 本地协议测试
runtime/omni-runtime/Scripts/python.exe -m unittest discover -s scripts/omni-service -p "test_*.py" -v

# 发布界面
powershell -NoProfile -ExecutionPolicy Bypass -File frontend/build.ps1

# 独立临时目录中的安装、保留与回滚测试
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-install-rust.ps1
```

2026-12-11 VR 陪伴原型验证（Linux）：界面 **189/189**（新增 5 项头显桥接测试）；伙伴组件 **49/49**（小宇 16、小澜 18、VR 房间 15）；WASM release 构建通过；在无头 Chromium（软件渲染）中用 IWER 模拟 Quest 3，配合本地模拟后端完成 VR 与 MR 的进入、按住扳机录音转写、瞄准卡片发送与退出。`scripts/open-on-headset.ps1` 只在 Linux 版 PowerShell 中用模拟 `adb` 检查了未启动、缺少 adb、未授权和正常映射四条路径。没有在 PICO 实机、真实 GPU 或 Windows 发布构建上验收。

2026-12-10 界面改版验证（Linux）：界面 **184/184**；伙伴组件 **34/34**（小宇 16、小澜 18）；WASM target 编译检查通过；使用本地模拟后端在无头 Chromium（软件渲染）中检查了各页面的桌面、平板与手机宽度。本轮没有完成 Windows 发布构建、真实 GPU、模型或设备验收。

2026-11-30 续接验证（Linux）：后端无需模型的库回归 **694 通过、0 失败、6 忽略、1 项模型资源测试过滤**；界面 **184/184**；机器人组件 **18/18**；WASM target 编译检查通过。具体改动、命令与未验范围见[陪伴平台续接记录](docs/COMPANION_PROGRESS_20261130.md)。本轮没有完成 Windows 发布构建、真实模型/设备或浏览器视觉验收。

此前 Windows 基线为后端核心 **738 通过、0 失败、24 忽略**、其余集成测试通过、Omni 协议 **11/11**。平台和提交不同，测试数量不直接代表覆盖率增减，也不替代本轮现场验收。

## 发布限制

- 真实麦克风、实体扬声器听感、摄像头现场画质和真实触摸设备需要按现场条件单独验收。
- 物理云台跟随、急停、拔插和长期运行不属于已通过能力。
- 人脸检测第三方权重包含不同的许可元数据；商业分发前必须完成适用许可审查。详见 `models/manifest.json`。
- 本产品是本机应用，不包含公共部署、账号系统或多租户云服务。
- 最终视觉验收以用户审阅实际界面为准，不以测试通过代替产品认可。

## 仓库结构

```text
rust/ai-tutor/       本机服务、教学、记忆、设备与 API
rust/tutor-ui/       Yew 界面与交互状态
frontend/            伙伴组件、静态资源、样式与 WebAssembly 构建
scripts/             安装、构建、本地服务和验证工具
models/              模型来源、版本、许可与校验清单
docs/                架构、CLI、设备与历史验收资料
runtime/             本机运行数据，不提交到 Git
archive/             已退出生产链路的参考原型
```

更多技术入口：

- [Rust 架构](docs/RUST_ARCHITECTURE.md)
- [统一陪伴智能体平台架构](docs/COMPANION_PLATFORM_ARCHITECTURE.md)
- [最新陪伴平台实施与验证](docs/COMPANION_PROGRESS_20261130.md)
- [CLI 使用说明](docs/CLI.md)
- [后端 API 交接](docs/BACKEND_API_HANDOFF.md)
- [验收报告](ACCEPTANCE_REPORT.md)

## 贡献

请保持档案隔离、草稿保护、显示确认、隐私和设备安全边界。不要提交真实学习记录、私有提示词、凭据、运行数据或模型权重。涉及模型或实体设备的能力声明必须附带真实验证范围。

## 许可证

项目源码采用 [MIT 许可证](LICENSE)。第三方依赖、模型和数据集遵循各自条款；项目许可证不覆盖第三方模型或数据集的许可。

小澜的立绘与绑定来自 Evan (@evanpunk2077) 的 Nano Banana 3 × WebGL2 Live2D Rig Viewer，采用 MIT 许可；角色文件由安装脚本按固定版本下载，不提交到仓库。来源、修改说明与许可全文见 [`models/companion/ATTRIBUTION.md`](models/companion/ATTRIBUTION.md)。
