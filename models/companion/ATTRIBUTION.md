# 小澜角色来源与许可

小澜的分层立绘、网格绑定和渲染方法来自 “Nano Banana 3 × WebGL2 Live2D Rig Viewer”。

- 作者：Evan (@evanpunk2077)
- 项目：https://github.com/fanhhh1103/nano-banana-3-live2d-rig
- 固定版本：`19dd886531e0742f825229fb872583c491be86d1`
- 许可：MIT（全文见文末）
- 立绘按上游说明由作者使用 AI 图像工具生成并拆分为 25 个透明部件。

## 本仓库包含与不包含的内容

- 角色部件图、`rig_manifest.json` 与上游 `LICENSE` 不提交到本仓库。`scripts/install-rust.ps1` 按 [`whale-maid.json`](whale-maid.json) 从上述固定提交下载并逐个校验 SHA-256，构建时与上游 `LICENSE` 一起放到 `/assets/whale-maid/`。
- `frontend/whale-engine.js` 与 `frontend/whale-rig.js` 改编自上游 `viewer/engine.js` 与 `viewer/rig.js`，文件头保留版权声明。

## AI Tutor 的修改

- 移除上游工作室界面：滑杆、相机控制、线框与分层展开视图。
- 头部偏转与俯仰只跟随已被接受的新鲜硬件姿态，与 `<ai-tutor-robot>` 共用 `frontend/companion-pose.js` 约定；不伪造云台读数，也不驱动设备。
- 新增陪伴心情（聆听、思考、说话）、轻点或按 Enter 触发的本地打招呼，以及只移动眼睛的指针注视。
- 启用减少动态效果时渲染静止姿态；增加取景（stage／bust／full）、GPU 资源释放和 WebGL 上下文丢失后的恢复。

角色名称用于识别同人主题，不表示 DeepSeek 或相关品牌官方出品、授权或背书。MIT 许可只覆盖上游作者的代码与素材权利，不授予任何第三方商标或角色权利。

## MIT 许可全文

```text
MIT License

Copyright (c) 2026 Evan (@evanpunk2077)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
