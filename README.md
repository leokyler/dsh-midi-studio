# midi-studio — 人机协作的 MIDI 创作插件

给任意 dsh profile/preset 增加完整的 MIDI 创作工作台：**创建 / 编辑 / 检查 / 对比 / 播放 / 渲染**
六个模型工具。Agent 可与人类协作谱曲——AI 起草、人审听、按反馈迭代编辑、`midi_compare`
看清人的改动、导出 WAV，全程不依赖任何外部 npm 运行时包（纯 TS 实现 SMF 编解码 + 内置软合成器）。

这是一个 **DSH 组合包（bundle）**：`package.json` 声明 `dsh.bundle`，软件包携带一层
`cordis.patch.yml`，用 `dsh plugin add` 装进任意 profile 后自动挂载插件行，符合
[打包与安装插件](https://deepseek-harness.github.io/deepseek-harness/develop/basic/publish) 的约定。

## 它能做什么

| 工具 | 作用 |
| --- | --- |
| `midi_create` | 从结构化音符模型创建 .mid（format 0/1、多轨、通道、GM 音色、拍号、速度） |
| `midi_inspect` | 解析任何 .mid：轨数、音色、音符数、音域、时长（拍/秒）、音符明细 |
| `midi_edit` | 音符级编辑：移调 / 改力度 / 改时值 / 量化 / 平移 / 增删音符 / 改通道 / 改音色 / **`merge_file` 多轨合并**（把另一份 .mid 的音轨并进来，支持选轨、平移、通道偏移、音色覆盖、追加到结尾） |
| `midi_compare` | 两个 .mid 的结构化 diff —— 「人改了什么」：added / removed / modified / suggested moves / suggested retunes + 轨级概览；division 不同时按拍归一化 |
| `midi_play` | 实时播放：探测宿主音频后端（aplay/paplay/play/ffplay/afplay）+ 设备，有设备就流式播放；无设备自动渲染 WAV 供事后听 |
| `midi_render` | 离线合成 .mid → 16-bit 立体声 WAV（免声卡，用于回听 / 分轨 / 分享） |

## 目录结构

```
midi-studio/
├── package.json        # bundle 清单：dsh.bundle.patch → ./cordis.patch.yml
├── cordis.patch.yml    # 挂载本 bundle 时插入的插件层（id: midi-studio）
├── tsconfig.json       # 构建配置（NodeNext ESM，严格模式）
├── src/                # TypeScript 源码（无运行时依赖）
│   ├── index.ts        # DSH Host 插件：name / inject / apply + 6 个工具 + prompt 指引
│   ├── midi.ts         # SMF 编解码 + 音符模型 + 编辑算子
│   └── synth.ts        # 内置软合成器：MIDI→PCM、WAV 编码、播放后端探测与流式播放
├── test/               # vitest 测试套件（覆盖率门槛见 vitest.config.ts）
│   ├── midi.test.ts    # SMF 往返 / 解码细节 / 防御 / 编辑算子 / merge_file / compareMidi
│   ├── synth.test.ts   # WAV 渲染 / 变速 / 复音上限 / 采样率 / 播放探测
│   ├── plugin.test.ts  # 插件面 + 完整人机协作闭环（create→inspect→compare→merge→render→play）
│   └── regression.test.ts  # 回归锚点：评审期发现并修复的 6 个缺陷
├── vitest.config.ts    # node 环境 + v8 覆盖率阈值
├── lib/                # 构建产物（tsc 输出，**已提交**——git 安装无需构建授权）
├── example-preset/     # 手动挂载的完整 preset（复制到 ~/.dsh/.agent-presets/<名>/ 即可）
└── README.md
```

`lib/` 是 `tsc` 从 `src/` 生成的产物并被纳入版本管理：git 安装拿到的是**构建产物**，
因此不需要 `prepare` 脚本，也不触发 pnpm ≥10 的 `allowBuilds` 构建授权。

## 安装（bundle 形式，推荐）

要求已安装 `dsh` CLI。任选一种来源：

```sh
# 1) 本地目录（本仓库 checkout）
dsh plugin --profile demo add /path/to/midi-studio

# 2) git 托管（需把 lib/ 一起提交；构建产物已入库，无需 allowBuilds）
dsh plugin --profile demo add "github:you/midi-studio#<sha>"

# 3) tarball（pnpm pack 产出，也不触发任何构建授权）
dsh plugin --profile demo add ./dsh-midi-studio-0.2.0.tgz

# 4) npm 发布后
dsh plugin --profile demo add dsh-midi-studio
```

命令做了什么（与官方发布教程一致）：

- 首次使用会初始化 profile（`@deepseek-ai/dsh-base` 作为第一个 bundle）；
- pnpm 在 profile 目录装好依赖，`dsh` 因本包声明了 `dsh.bundle` 把它追加进
  `dsh.profile.bundles`；
- 生效配置按层组合：`@deepseek-ai/dsh-base` → 本 bundle 的 `cordis.patch.yml`
  → profile 自己的 `cordis.patch.yml` → `$DSH_HOME/cordis.patch.yml` → 各 `--patch` overlay。

验证层 + 启动：

```sh
dsh --profile demo --dump-config   # 应看到 "# == dsh-midi-studio" 层与 midi-studio 行
dsh --profile demo
```

插件行（来自 `cordis.patch.yml`）：

```yaml
- insert:
    - id: midi-studio
      name: dsh-midi-studio
      config:
        root: !!js process.cwd()
        playable: auto
        sampleRate: 44100
```

> **文件写到哪里？** 工具默认把 `.mid` / `.wav` 写到 **当前调用会话的工作区**
> （`agent.session.header.cwd`）——与 DSH 的 fs / lsp / bash 工具一致，保证各会话互不
> 冲突，而不是写进宿主进程的启动目录。`config.root` 只是**显式兜底**：仅在调用没有
> 会话工作区（例如独立脚本运行时）才生效。若想强制所有调用都落到某个固定目录，把
> `root` 改成绝对路径即可。

用户可以在自己 profile 的 `cordis.patch.yml` 里按 `id` 覆盖该行（patch 会替换整段
`config`，覆盖时需重述要保留的每个键）。卸载：

```sh
dsh plugin --profile demo remove dsh-midi-studio
```

## 手动挂到任意 preset（另一种方式）

不建 profile 也可以：把整个 plugin 目录放进 preset 目录，在 `agent.cordis.yml`
末尾加一行（`name` 相对 preset 目录解析）：

```yaml
- id: midi-studio
  name: './midi-studio/lib/index.js'
  config:
    root: !!js process.cwd()   # 显式兜底目录；缺省时工具写入当前会话工作区
    playable: auto             # auto | true | false
    sampleRate: 44100
```

与 `skill-learner` 相同：该插件**不发布任何 service**，只往调用 scope 的工具层注册
工具并加 prompt 段落，因此**无需 isolate realm**，多个 preset 各挂各的不冲突。

快速落地：`example-preset/` 里是现成的 `preset.yml` + `agent.cordis.yml`
（standard 组合 + midi-studio 一行）。把它连同 `midi-studio/` 目录一起复制到
`~/.dsh/.agent-presets/<新名字>/`，新 preset 即可在 GUI 里选用。

## 构建与测试

```bash
pnpm install          # devDependencies：typescript + @types/node + vitest（无运行时依赖）
pnpm build            # tsc src/ → lib/（index.js + midi.js + synth.js + .d.ts）
pnpm test             # vitest run —— 直接跑 src 的 TS，无需先构建
pnpm test:watch       # vitest 监听模式（开发时用）
pnpm test:coverage    # vitest run --coverage —— v8 覆盖率门槛（低于 80% lines 会红）
```

测试套件为 **vitest**（node 环境，工作站 `<60ms`、常规 <1s）：`test/midi.test.ts`（SMF
往返、解码细节、异常输入、编辑算子、merge_file、compareMidi）、`test/synth.test.ts`（WAV
渲染、变速、复音上限、采样率、播放探测）、`test/plugin.test.ts`（插件面 + 完整人机协作
闭环 + 路径逃逸等安全探测）、`test/regression.test.ts`（评审期修复的 6 个回归锚点）。
断言与原先的 `self-test.ts`（已移除，git 历史可查）一一对应，全部迁移到
describe/it/expect；覆盖率门槛设在实测值之下并随套件增长而上调。

## 人机协作工作流（写入 prompt 的指引）

1. `midi_create` 起草（beat 定位，如 `beat: 2.5`、`beats: 0.5`；MIDI 音高 60 = C4）。
2. `midi_inspect` 核查并向人报告结构。
3. 收人类反馈，用 `midi_edit` 迭代：移调、力度、量化、增删。
4. 人拿回自己的版本后，用 `midi_compare` 对两个 .mid 做结构化 diff，看清楚
   「人改了什么」（新增/删除/修改/搬移 + 轨级变化）。
5. 用 `midi_edit` 的 `merge_file` 把双方的音轨**合并回一个文件**：可只并人的新轨
   （`track: N`）、拼接到当前内容后（`appendAtEnd: true`）、或错位放在指定小节
   （`offsetBeats`）；`channelOffset` 避免两版都用同一通道互相踩音色。
6. 有音频设备 → `midi_play` 试听；否则 `midi_render` 导出 WAV 给人。

这样 AI 与人类各自贡献轨道/意见，命中「人出主意、AI 落谱、人审听、AI 改谱、**合轨定稿**」
的协作回路。

## `midi_compare` 的匹配规则（为什么它知道「人改了什么」）

MIDI 音符没有稳定 ID，`midi_compare` 用启发式对齐：

1. **按 `(pitch, channel, tick)` 多重集匹配**——两侧都有的视为 unchanged 对（支持
   同音重复音）；只在一侧的分别计入 added / removed。
2. **matched 对里力度或时值变化** → `modified`（带 was 值）。
3. **新增音符与同 `(pitch, channel)` 的删除音符配对** → `suggestedMoves`（人把音符
   拖走了）。
4. **新增音符与同 `(channel, tick)` 但音高不同的删除音符配对** →
   `suggestedRetunes`（人原地改音高）；retune 先于 move 消费，避免重复计数。
5. 两文件 division 不同时，全部折算到 480-tick 空间再比，输出带 `normalized: true`。

## `merge_file`（多轨合并，协作闭环的收尾）

`midi_edit` 的 `merge_file` 算子把另一份 .mid 的音轨导入当前文件，把「AI 的谱」和
「人的谱」合成一个文件：

```json
{ "op": "merge_file", "file": "human.mid" }                    // 并入全部音轨
{ "op": "merge_file", "file": "human.mid", "track": 2 }        // 只并入第 3 轨
{ "op": "merge_file", "file": "human.mid", "appendAtEnd": true } // 拼到当前内容后面
{ "op": "merge_file", "file": "human.mid", "offsetBeats": 8, "channelOffset": 2,
  "program": 40, "name": "bridge" }                             // 错位 + 通道平移 + 覆盖音色/轨名
```

- `track`：只并源文件某一轨（默认全部）。
- `offsetBeats` / `offsetTicks` / `appendAtEnd`：三种定位方式（显式拍/显式 tick/自动接尾）。
- `channelOffset`：导入时平移通道（钳制 0-15），避免两版都占 channel 0 时音色互相覆盖。
- `program` / `name`：覆盖导入音轨的 GM 音色与轨名。

## 播放后端说明（诚实探测）

`midi_play` 先探测两件事再行动：

- **players**：在 `aplay → paplay → play → ffplay → afplay` 中找可执行的播放器；
- **device**：Linux 检查 `/dev/snd` 目录、macOS 检查 `afplay`、Windows 不支持裸流。

- 环境**有设备 + 有播放器**：MIDI 用内置合成器渲染成 PCM，以 100ms 分块按音频时钟
  流式喂给播放器（`aplay`/`paplay`/`play`/`ffplay` 的 raw PCM 通道），实时出声；
  也顺带写一份 WAV。
- 环境**无设备**（如无声卡容器）：如实报告 `no audio device`，并把合成好的 WAV 写到
  磁盘供事后听。**绝不假装播了**。

`midi_render` 则完全离线、确定性输出 WAV，任何环境可用。

## 内置合成器（sketch-grade）

不依赖 soundfont / 采样库：每个 GM 音色族（钢琴/风琴/吉他/贝斯/弦乐/铜管/簧管/
长笛/lead/pad/打击乐…）映射一套「谐波串 + 衰减 + ADSR + 亮度」配方，按力度与通道
声像合成。音质足够在创作回路里审听，不是成品级乐器。速度 44100Hz、16-bit 立体声。

## 运行时契约（TS 类型已内联在 src/index.ts）

- 工具注册：`ctx.get('tools').register({ name, description, parameters, output: { schema, render }, execute })`
  （`parameters` 必须是**严格 JSON Schema**：对象根 `type: 'object'` + `properties` +
  `required` 数组；参数名不得与 JSON Schema 关键字在同一节点级冲突。tools 注册表会将其
  原样投射给模型提供方并接受严格校验——曾以 `required: true` 属性级写法 + 缺顶层
  `type` 导致 400，已修正并经 2020-12 元校验器验证）。
- 二进制落盘：宿主 `fs` 服务是文本向（无二进制写原语），插件直接用 `node:fs`
  读写 .mid/.wav（与 dsh-tool-bash 内部用 node:child_process 同理，属宿主插件自带能力）。
- 播放后端：探测用 `execFileSync`（同步、不阻塞太久），流式播放用 `spawn` + stdin 分块。
- prompt 段落：`systemPrompt.section({ name, order, text })`。
- 插件模块导出 `{ name, inject, apply }` 命名形状（loader `unwrapExports` 兼容）；
  加载器按 `main: lib/index.js` 解析。

## 已知限制 / 后续可做

- 合成器是 sketch-grade；要成品音色可后续接 `fluidsynth`（宿主有就优先用它播 .mid，
  已留 `playFile` 路径）。
- `midi_edit` 尚未支持 CC / pitchbend 事件级编辑；可扩展 `applyOneEdit` 算子集。
- `merge_file` 目前是全量/单轨导入 + 整体平移；`pareTo`（拿 B 的改动**替换** A 的同名轨，
  而不是并排保留两轨）是「人改了 AI 的轨」场景的更省事形态，可后续加。
- `midi_compare` 的对齐是启发式（按 pitch/channel/tick 匹配），对「同音反复且时值全变」
  的极端情况可能误判为 add+remove；id 性标注（如 Cubase/DAW 导出的 note-id）可作为后续增强。
- Windows 尚无裸流播放映射（走 WAV 导出路径）。

## License

MIT