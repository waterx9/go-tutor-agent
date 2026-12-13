# Go Tutor Agent — 围棋自学教练 Agent

> **核心理念：引擎出事实，LLM 只措辞**  
> 基于 **KataGo 客观主模型 + HumanSL 拟人模型** 的本地围棋自学与陪练工作台，结合 9 维度确定性棋理分析引擎与防幻觉 Validator 门禁，支持零依赖本地启动（Node.js 22+ 原生 SQLite，无需安装任何 npm 第三方依赖）。

## 核心功能

1. **KataGo 拟人对弈 & 异步实时教练**
   - 支持 **全局对弈 / 中盘训练（随机均势中盘）/ 收官训练（随机均势官子）** 三种模式。
   - **落子应答与教练分析彻底异步解耦**：AI 应手速度恒定无耗时泄题，教练诊断与 LLM 精讲在后台通过 SSE 异步推送；支持随时隐藏/展开实时解说界面。
   - 支持点击分析列表中任意一手卡片，基于该手落下前的盘面定向追问，并将答复就地展示在该手下方。
   - 支持 18k–9d 野狐段位自动映射 KataGo `humanSL` 拟人陪练档位。
2. **野狐 SGF 复盘 & 苏格拉底式反问讨论**
   - 自动解析野狐 SGF（UTF-8/GBK 编码嗅探、`KM[375] -> 7.5` 贴目修正），绘制 KataGo 客观胜率波动曲线与选点胜率变化气泡。
   - 内置 **9 维度确定性棋理差异引擎**：覆盖先手/脱先、味道/补断/撞厚、棋形缺陷、九宫格区域得失、次序/劫争、10 种特定手筋（双打吃、倒扑、征子、枷吃、挖等）、官子双先/逆收价值、以及大局模样/打入/浅削/取地取势抉择。
   - 支持在棋盘上 **框选区域 / 点选大龙 / 连续点击 1–3 手试下序列** 进行空间锚定提问。
   - 所有变化图演示均支持 **`←` / `→` 键盘单步前进回退** 与完整提子规则模拟。
3. **定式实验室 & 周报/棋力校准**
   - 精选常用定式探索、错着惩罚演示与盲摆默写考核。
   - 基于极大似然估计（MLE）的 `humanSL` 真实棋力校准与每周弱项诊断报告。

---

## 快速开始（零依赖体验）

### 环境要求
- **Node.js 22.5+**（推荐 Node.js 24 LTS，使用内置 `node:sqlite`，无需 `npm install`）

### 1. 克隆并启动（开箱即用）
```bash
git clone <your-repo-url>
cd go-tutor-agent
```
- **Windows**：直接双击 `start.bat`（或在终端运行 `node src/server.js`），服务就绪后自动打开 `http://127.0.0.1:8787`。
- **macOS / Linux**：运行 `node src/server.js`，浏览器访问 `http://127.0.0.1:8787`。

> 未挂载 KataGo 时，系统会自动使用内置轻量战术评估引擎运行，可直接完整体验所有界面与流程。

---

## 挂载真实 KataGo 双模型（推荐）

由于 KataGo 可执行文件与系统/显卡强相关且模型权重约 188 MB，本仓库不包含引擎二进制与权重文件。

### 方式 A：Windows 一键自动下载脚本（推荐）
在项目根目录打开 PowerShell 运行：
```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup_katago.ps1
```
脚本将自动从 KataGo 官方 GitHub Releases 下载 OpenCL 版 `katago.exe` 与两个官方模型权重并放入 `data/engine/`。

### 方式 B：手动下载（Windows / macOS / Linux）
1. 从 [KataGo Releases](https://github.com/lightvector/KataGo/releases) 下载对应你系统的版本（Windows NVIDIA/AMD 显卡推荐 OpenCL 版，无独显选 Eigen CPU 版），将 `katago.exe`（及附带 `.dll`）放入 `data/engine/`。
2. 下载以下两个官方模型放入 `data/engine/` 并重命名为：
   - 客观主模型：`b18c384nbt.bin.gz`（[KataGo Networks](https://katagotraining.org/networks/)）
   - 拟人模型：`b18c384nbt-humanv0.bin.gz`（[KataGo HumanSL](https://github.com/lightvector/KataGo/releases/tag/v1.15.0)）
3. 配置文件默认自动读取 `data/engine/analysis_trt.cfg.example`。若你是双显卡设备（核显 + 独显），可复制一份为 `data/engine/analysis_trt.cfg` 并取消注释 `openclDeviceToUse = 0` 指定独显编号。
4. 首次运行 OpenCL 版时，KataGo 会自动为你的显卡做 1–2 分钟的一次性调优缓存，之后 19×19 120 visits 仅需约 150–300 ms。

---

## 配置 LLM API Key（可选，用于深度自然语言讲解）

1. 启动网页后，点击右上角 **「未配置 LLM Key」** 或进入 **「周报与配置」** 标签页。
2. 填入任意 OpenAI 兼容接口（如 DeepSeek、OpenAI、本地 Ollama 等）的 Base URL、模型名与 API Key，点击「测试连通性」与「保存配置」。
3. Key 仅保存在本地 `data/llm_config.json`（已被 `.gitignore` 忽略），不会上传至任何第三方或 Git 仓库。

---

## 运行自动化测试

```bash
node --test tests/unit.test.js tests/e2e.test.js
```
（包含 25 例反幻觉黄金集 100% 门禁测试与端到端全链路测试。）
