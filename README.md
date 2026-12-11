
# 标本成像台架物证

成像台试验组件处理一个合成图块。组件先记入准备区，在满足质量门槛时把图块编号和统计值发布到结果区。台架用于复核升级前后的一次实际执行，以及组件异常退出前是否已经改写结果区。所有输入都是人工构造的整数样本。

## 运行

使用 Linux、Node.js 24.22.2 和 npm 11.19.1。执行、构建及校验均使用 Node.js 内置功能。构件字节由仓库内的台架样本生成。

```sh
npm run build
npm test
npm run acceptance
```

`build` 对源码执行语法检查，解析并验证台架的八种单构件与五种双构件 Wasm 构件。`test` 覆盖执行边界、调用点、结果判定、重放、存档及主/辅双构件归属。`acceptance` 走真实命令行，同时核对运行结果、证物大小和采集进程的峰值内存。工况选项可通过 `node tests/acceptance.mjs trap` 或 `node tests/acceptance.mjs paired` 单独复演。产出只写调用方指定的本地存档，集成验收使用临时目录。

```sh
node src/cli.mjs catalog
node src/cli.mjs paired-catalog
node src/cli.mjs run --store ./build/witnesses --artifact reference --case fixtures/bright.json
node src/cli.mjs run --store ./build/witnesses --artifact early --case fixtures/bright.json --metrics
node src/cli.mjs run --store ./build/witnesses --artifact paired-reference --helper helper-reference --case fixtures/normal.json
node src/cli.mjs list --store ./build/witnesses
```

`run` 打印完整证物编号，可用于下面的 `ID`。带 `--metrics` 时，一并返回墙钟耗时、该 Linux 进程峰值 RSS、采样次数和规范证物的字节数。计量不参与证物编号。

| 命令 | 用途 |
| --- | --- |
| `paired-catalog` | 列出主/辅双构件及其角色、函数表，以及已登记的构件组合 |
| `verify --store DIR ID` | 复算编号、原始字节身份与报告，输出校验后的摘要 |
| `inspect --store DIR ID` | 查看全部报告及函数表（双构件按角色分别给出） |
| `inspect --store DIR ID --stage N` | 回查当次采样的函数、指令文件偏移、附近原字节和指令，默认按事件所属角色解析 |
| `inspect --store DIR ID --function N [--role main\|helper]` | 按二进制内的函数编号查看观测和终止位置；双构件须用 `--role` 区分同编号函数 |
| `inspect --store DIR ID --region ZONE` | 查看输入、草稿或发布区的运行前后快照及连续变化区间 |
| `compare --store DIR LEFT RIGHT` | 核对同工况两份执行的首次阶段或字节分歧、终点、发布区与构件身份 |
| `replay --store DIR ID` | 在相同本地构件与运行时重做一次执行并比较原编号 |
| `list --store DIR --limit N --after ID` | 按证物编号翻页检查存档，单条损坏会显示其状态 |
| `sweep --store DIR --artifact NAME --case FILE --radius N` | 扫描给定上限周围的一组实际工况，存下每轮证物并标出跨越和缺证区间 |

## 主/辅双构件

成像台可把图块累计交给实验室维护的辅助 Wasm 构件，主构件仍独立决定是否发布。`run` 加 `--helper NAME` 即走双构件路径，证物 `schema` 升为 2、`kind` 为 `paired`，同时封存主、辅两个角色的实际字节与各自 SHA-256；不带 `--helper` 时仍是兼容的单构件证物（`schema` 1）。

两个角色都导出 `run`、都只有编号 1–3 的本地函数，部分函数同名且指令布局重合，因此仅靠函数编号、名称或文件偏移无法区分角色。每个观察与陷阱帧都带角色标签，并按**当时真正运行的那个构件的字节和文件位置**解析；把另一构件同编号函数的偏移混入帧中会得到 `verified: false`（`non-instruction-coordinate`），无法跨构件嫁祸。

只有 `paired-catalog` 中登记的主/辅标签对才允许执行，且登记身份绑定实际字节指纹。辅构件正常返回后宿主才把草稿区交接给主构件并置确认标志；辅构件陷阱或中断时不交接。对一份已封存运行，换成标签相同、字节不同的构件无法通过重放的字节身份门（`artifact-changed`），不能被当作当天使用过的组合。

双构件判读区分失败归属与发布事实：辅构件陷阱而主构件安全拒绝、发布区保持清洁时记为 `trapped`，可分别查到辅构件的陷阱归属与主构件未发布；辅构件累计被篡改而主构件独立复核拒绝时，同时保留 `helper-result-mismatch` 与 `main-rejected-invalid-helper-result`；主构件在辅构件结果未确认时仍发布，会留下可复查的 `published-without-helper-confirmation` 独立判断问题。双构件每轮每个构件处理一个图块，采集进程峰值 RSS 与单证物大小沿用同一上限（128 MiB / 64 KiB）。


工况文件为 UTF-8 JSON，schema 为 1，`name` 是短标签，`pixels` 是 4–32 个 0 到 255 的合成字节，`limit` 在 1–8160，`slot` 在 1–65535。比较使用像素、限制及槽位，标签不影响工况等价性。组件使用单页线性内存，输入区始于 16，草稿区始于 128，发布区始于 256。草稿与发布区按小端 32 位字记录元素数、总量、槽号和发布标志。准备完成且总量不超过阈值时可发布。正常拒绝后发布区仍保持原样。

运行只接受仓库内的构件。每次创建独立 worker 和 Wasm 实例，观测到达上限时记录未完成，执行超时直接失败且不封存。程序使用受控回调捕获实际 Wasm 帧和指定内存。帧只有在与原字节的指令起点、调用目标及入口相符时才可为阶段归因。项目反汇编器支持台架所用的 Wasm 1.0 指令子集。 `verify` 可离线检查证物内部一致性， `replay` 还要求本地构件与运行时精确对应，SHA‑256 用于一致性和不可混淆的引用。

可证明的正常结果为 `published` 和 `declined`。其它运行可能在保持发布区清洁时发生 `trapped`，也可能在异常前已经留下字节而成为 `unsafe-publication`，或因阶段证据不足显示 `incomplete`。`afterPublication` 可用于查验实际残留，`published` 只有完成资格证明时才给出有效业务结果。

普通本地文件系统内，每条证物先完整写入暂存文件，再原子接入摘要路径。相同结果复用原文件，损坏对象需要人工核对。证物内携带该次实际模块字节和运行方法所需的输入。完整证物用于本地读取与验证。

