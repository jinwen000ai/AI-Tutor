# Jinwen He · Slides 10–11: rehearsal lines (v3.6)

The slide content changed in v3.6, so these lines replace the Slide 10 and Slide 11 sections of `RBM_Keynote_Script.md`.

They are for rehearsal only. Learn the idea behind each click and say it in your own words. Reading word for word from notes or presenter view scores 0 for Individual Communication.

Timing: Slide 10 runs 50 s (04:29–05:19) in the team plan, and the embedded video adds 61 s on top. Slide 11 runs 36 s (05:19–05:55). At a natural pace of about 140 words per minute, the lines below are about 111 words (≈ 48 s) and 84 words (≈ 36 s). The team time plan does not yet include the 61 s of video: agree with the team where that minute comes from.

---

## Slide 10 · The Tutor: one turn, end to end (50 s)

**On entry** (title only)
> Here is one turn of the Tutor, end to end.

中文意思：下面从头到尾走一遍 Tutor 的一轮对话。

**Click ①** Cards 01–03 appear: on the child’s computer.
> On the child’s computer, the child holds to talk, Whisper transcribes locally, and the child checks the words before sending. Our Rust service then builds one request, where every piece of evidence keeps its source.

中文意思：在孩子的电脑上，孩子按住说话，Whisper 在本机转成文字，孩子确认文字后才发送。然后我们的 Rust 服务组装一次请求，每条证据都保留来源编号。

**Click ②** Card 04 appears: the remote call.
> Only this teaching text leaves the computer. The model has no tools; it must answer in one strict JSON format.

中文意思：只有这段教学文字离开电脑。模型没有任何工具，只能按一种严格的 JSON 格式回答。

**Click ③** Cards 05–06 appear: back on the computer.
> Back on the computer, we validate every reply. Nothing changes until it is shown, and the voice can be stopped anytime.

中文意思：回到电脑上，每条回复都要先通过校验。回复显示之前，任何状态都不会改变；朗读随时可以停止。

**Click ④** The bottom row appears: a real reply and what leaves the computer.
> This is a real DeepSeek Flash reply in a simulated activity: change one condition. Voice, camera and records stay local.

中文意思：这是模拟活动中 DeepSeek Flash 的一条真实回复：只改一个条件。声音、画面和记录都留在本机。

**Click ⑤** The video plays full screen (61 s).
> Here it is in action.

中文意思：来看它实际运行的样子。

Stay quiet while it plays: the narration carries it. Click the video itself to pause if you need to. When it ends, PowerPoint returns to this slide; one more click goes to slide 11. If the team decides there is no time for the video, skip click ⑤: after click ④, type 11 and press Enter to go straight to slide 11.

If you are short of time, skip the click ② sentence about JSON. The orange dashed card already makes the point.

---

## Slide 11 · The Memory: no source, no memory (36 s)

**On entry**
> Memory has one rule: no source, no memory.

中文意思：记忆只有一条规则：没有出处，就不记。

**Click ①** Card 01: Propose.
> The model can only suggest, quoting the child’s own words.

中文意思：模型只能提议，而且必须引用孩子的原话。

**Click ②** Card 02: The gate.
> Our Rust store decides: the quote must match word for word, it must come from the child, a teacher or the simulator, and a plan never becomes a result.

中文意思：存不存由我们的 Rust 存储层决定：引用必须逐字吻合；来源只能是孩子、老师或模拟器；计划永远不会被当成结果。

**Click ③** Card 03: Use and control.
> Memory returns as history; today’s modules are always re-confirmed, and families can correct or forget.

中文意思：记忆只作为历史被调出；今天用的模块每次都要重新确认，家长和孩子可以纠正或删除记忆。

**Click ④** The MY PATH band appears, then hand on to Haonan.
> I planned vision and action, delivered this Tutor, and next connect real devices. Haonan will show how we read the child’s state.

中文意思：我计划的是视觉与动作系统，交付的是这个 Tutor，下一步接入真实设备。接下来由 Haonan 介绍我们怎样读取孩子的状态。

Keep the handoff sentence exactly as it is. The team’s timing depends on it.

---

## If a judge asks (hidden appendix A6)

- **"Which parts are real?"** Two real DeepSeek Flash requests (HTTP 200, the second took about 2.6 s). Local face detection found 1 face in a web photo, confidence about 0.906. The car and its modules are simulated, and the Tutor does not drive motors (`actuator_execution = false`).
- **"Do all tests pass?"** All 179 UI tests pass, with 0 failures. The full service suite has 696 passing and 24 ignored. Two Kimi isolation tests fail, in workspace files this release did not change, and they are not counted in this acceptance. All of these numbers are repository-reported.
- **"Do you read emotions?"** No. Emotion is switched off (`emotion.enabled = false`), and we infer neither identity nor emotion from faces.
- **"What goes to the cloud?"** Only the teaching text and the anonymous context it needs, sent to Kimi or DeepSeek. Audio, video and records stay on the computer. Raw audio and video are not saved by default.
- **"Why should a memory be trusted?"** The model only proposes. The Rust store accepts a memory only if its quote appears word for word in an active source from the learner, a teacher or the simulator. A source that changes invalidates any memory still pending on it.

Source: AI Tutor GitHub release 115b9c3 (26 Nov 2026): README, `docs/RUST_ARCHITECTURE.md`, `docs/PRESENTATION_GUIDE_20261126.md`, `prompts/tutor_core.md`, `src/tutor.rs`, `src/store/memory_policy.rs`, `src/store/consolidation.rs`.
