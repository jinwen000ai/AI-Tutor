# AI Tutor · Final Roadshow materials

This branch holds the materials for the final roadshow. It contains no code; the code lives on the other branches.

| File | What it is |
|---|---|
| `RBM_Final_Roadshow_v3_6_JinwenHe.pptx` | **Current deck.** v3.5 with Jinwen He's technical slides redone: slides 10–11 and hidden appendix A6. The showcase video is embedded on slide 10, so the file is about 84 MB |
| `JinwenHe_slides10-11_script.md` | Rehearsal lines for slides 10–11, click by click (English, with the meaning in Chinese), plus answers for judges' questions |
| `AI-Tutor-promo-v3.mp4` | AI Tutor showcase video: 1920×1080, about 61 s, English narration with English and Chinese subtitles |
| `RBM_Final_Roadshow_v3_5.pptx` | Roadshow deck v3.5, unchanged from the original |

## What changed in v3.6

Only three slides changed. The other 42, including slides 8–9 of Jinwen He's segment, are the same as in v3.5.

| Slide | In v3.6 |
|---|---|
| 10 · The Tutor: one turn, end to end | One Tutor turn in six steps (hear, confirm, context, ask, check, deliver), grouped by where each step runs: on the child's computer, remote (teaching text only), then back on the computer. Below them: a real DeepSeek Flash reply from a simulated activity, what leaves the computer, and the showcase video |
| 11 · The Memory: no source, no memory | Propose → the gate in the Rust store → use and control (inspect · correct · forget), then the MY PATH band and the handoff to Haonan Jiang |
| A6 (hidden appendix) | Backup for technical questions: how it is built, what was verified on 26 Nov 2026 (repository-reported), and what we claim and do not claim |

The technical facts on these slides come from AI Tutor release 115b9c3. The source line on each slide and the speaker notes name the files. The speaker notes for all three slides are rewritten: key words, click cues and stage cues.

## Where the video goes in the deck

The video belongs to **Jinwen He's** personal segment: STEP 1 OF 5 · TUTOR & MEMORY, slides 8–11, 03:47–05:55. In v3.6 it is **embedded on slide 10**, in the bottom row next to the real reply.

| Slide | Role |
|---|---|
| 8–9 | Open the segment live: one loop, five owners; the question for this step is "What is the child trying?" |
| 10 | Clicks ①–④ build the slide live: one turn, end to end. Click ⑤ plays the video full screen. It shows the Tutor at work in the product: observe first → change one condition → speech recognised on this computer, sent only after the child confirms → source-linked memory (inspect · correct · forget) → memory is a hint, not a fact |
| 11 | Memory live, then MY PATH and the handoff to Haonan Jiang |

During the video, click it to pause or resume. When it ends, PowerPoint returns to slide 10, and the next click goes to slide 11.

The video is on slide 10 rather than on a slide of its own because other slides cite page numbers ("p. 10", "p. 17", "p. 22", "p. 31", and the page list in appendix A8). A new slide would shift those numbers.

**Timing:** the team plan gives slide 10 50 s (04:29–05:19). The video adds 61 s that the plan does not include yet, so agree with the team where that minute comes from. To leave the video out, skip click ⑤: after click ④, type 11 and press Enter to go straight to slide 11.

> The video's narration is probably not counted as your own live speaking for Individual Communication. If you want to talk over the video live, cut a version with no narration (background music and on-screen labels only).

## Narration script

| # | English (narration) | Chinese subtitle |
|---|---|---|
| 1 | When a build fails, an AI can hand over the fix in a second. | 搭建失败时，AI 一秒钟就能把修法递过来。 |
| 2 | Our tutor helps the child figure it out. | 我们的 Tutor，帮孩子自己想明白。 |
| 3 | Meet Xiao Lan, the tutor in step one of our loop. | 这是小澜，我们闭环第一步里的 Tutor。 |
| 4 | Children choose the look: Xiao Yu the robot, or Xiao Lan the whale, a nod to DeepSeek, the model behind her replies. | 形象由孩子选：机器人小宇，或者鲸鱼小澜，致敬为她生成回答的 DeepSeek。 |
| 5 | The look changes. The teaching doesn't. | 外形可以换，教法不变。 |
| 6 | The child sets the goal: stop the car before the wall, then turn on a green light. | 目标由孩子提出：让小车在墙前停下，再亮绿灯。 |
| 7 | She won't build it for the child. First, keep the car still, and watch the distance reading. | 她不替孩子搭。先让小车静止，看测距读数怎么变。 |
| 8 | The child reports: it stopped too close last time, I want a bigger gap. | 孩子报告：上次停得太近了，这次想留大一点的间隙。 |
| 9 | Speech is recognised on this computer, and sent only after the child confirms it. | 语音在本机识别，孩子确认后才发送。 |
| 10 | Her advice: change only one condition, the trigger distance. | 她的建议：只改一个条件，触发距离。 |
| 11 | Memory keeps the child's own report, with its source: inspect it, correct it, or forget it. | 记忆保存孩子自己的报告和来源：可以查看、更正、遗忘。 |
| 12 | And memory is a hint, not a fact. Every new activity re-checks today's modules. | 记忆只是提示，不是事实。每次新活动都重新确认今天的模块。 |
| 13 | Next, the same tutor sits beside the child, in VR and on the web. | 接下来，同一个 Tutor 坐到孩子身边：在 VR 里，在网页上。 |
| 14 | From building machines, to building understanding. | 从搭建机器，到搭建理解。 |

## Notes and disclosures (also on the video's end card)

- **What is real:** the footage is a real screen capture of the current development build.
- **What is simulated:** the learner, the activity and the speech input.
- **The tutor's replies:** both replies are real DeepSeek Flash outputs from the 26 Nov 2026 verification run (release 115b9c3), replayed in the video.
- **Not finished yet:** VR and shared web reading are prototypes still in development. The VR footage comes from a headset emulator.
- **Narration:** synthesized offline.
- **What the tutor does not do:** in line with the deck, `emotion.enabled = false`, and the Tutor does not drive the hardware.
- **Authorship:** AI Tutor is shared work by Jinwen He and Haonan Jiang. Character art and rig: Evan (`evanpunk2077`), nano-banana-3-live2d-rig, MIT License.
- **Trademark:** DeepSeek is a trademark of its owner. This video is not affiliated with DeepSeek.
