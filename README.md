# Dory Chat + Ouro Fast Inference Engine (CUDA `v9` + Pure-Rattle SM 7.5 PTX)

A local-first, loopback-only AI desktop chat framework (**Dory Chat**) paired with a high-throughput inference engine for **ByteDance Ouro-1.4B-Thinking** and **Ouro-2.6B-Thinking** Universal Transformers (plus Dory 2.0 4B GGUF and Jetson 64GB remote backends).

Engineered and verified on a **6 GB NVIDIA GeForce RTX 2060 (Turing `sm_75`)** on Windows.

---

## Highlights

- **Full-Model CUDA Graph Decode (`ouro_cuda_v9.dll`):**
  - Captures embedding lookup, all programmable Universal Transformer passes (`K = 1..8`), fused Sandwich `RMSNorm + ResidualAdd + NextRMSNorm`, direct INT8/FP16 Split-K FlashDecoding attention, and GPU-resident 5-bit `W5G64` `lm_head` into **one single CUDA Graph replay per token** (cutting 1,056–2,112 WDDM kernel launches/token down to 1).
  - Zero-shared-memory L1 + Turing hardware `lop3.b32` + precomputed `s_xsum` W4G64 & W5G64 GEMV kernels (1-row 8-warp for `N < 10000`, 2-row 8-warp for `N >= 10000`, up to **240.5 GB/s** on RTX 2060).
  - Single-sync top-k/top-p GPU sampling (`<=256` sort) and `O(1)`-amortized UTF-8 incremental decoding.
- **31×–74.5× Faster Hybrid GPU+CPU FP16 Prefill (`Ouro 2.6B FP16`):**
  - GPU-streamed FP16 Tensor Core prefill streams CPU-offloaded layer weights through a single reusable `<=44 MiB` GPU buffer, with FP32 MKL/oneDNN fallback (`7.3×` vs PyTorch CPU FP16) and 2-row AVX2+F16C OpenMP CPU GEMV decode.
- **Programmable Ouro Passes, Adaptive Early Exit & Full Context Bounds:**
  - Selectable `1..8` UT passes (`1..4` trained, `5..8` extrapolated), adaptive early-exit gate threshold (`1.0`, `0.90`, `0.75`, `0.50`), and `4K–64K` context bounds with dynamic VRAM/CPU-spill guards and pre-packed disk cache (`v8`).
- **Pure-Rattle (`sm_75`) PTX Kernels & Compiler Patches (`rattle-sm75-ptx/`):**
  - Includes 10 new Turing `sm_75` LLM PTX builtins (`lop3.b32`, `f16x2` arithmetic/pack/unpack, `shfl.idx`, `ld.global.nc`) as clean `git format-patch` diffs for Rattle / RAF plus 5 compiled pure-Rattle (`.rt`) Ouro GPU kernels (`rmsnorm`, `rmsnorm_add`, `swiglu`, `w4g64_gemv`, `fp16_gemv`).
- **Dory Chat Framework (`dory-chat/`):**
  - Loopback-only (`127.0.0.1`) Node.js server with live mid-chat backend + GUI hot-loading (`midchat-hotload.cjs`, `hot-supervisor.cjs`, `hotreload.js`), deferred single-tool MCP routing (`deferred-tools.cjs`), persistent 24/7 autonomy (`persistent-autonomy.cjs`), and an interactive **Local AI Workers / Close Zombie Workers** manager (`dory-workers.cjs/.js`, `POST /workers/close`).

---

## Verified RTX 2060 (`sm_75`, 6 GB) Benchmarks

### End-to-End Decode Speed (CUDA Graph `v9` vs. Eager / Prior)
All `v9` CUDA Graph outputs verified **bit-exact (`max_diff = 0.000000`)** against `v8` across all 96 layers (`Ouro 1.4B K=4`) + `lm_head`.

| Configuration | Eager `v8` | CUDA Graph `v8` | **CUDA Graph `v9` (Fused Norm)** | Notes |
|---|---:|---:|---:|---|
| **Ouro 1.4B W4G64 (`K=4` loops · 96 virtual layers)** | `22.8 tok/s` | `53.0–57.0 tok/s` | **`57.3 tok/s`** (`17.45 ms/tok`) | ~**23×** faster than original `2.4 tok/s` NF4 baseline |
| **Ouro 1.4B W4G64 (`K=2` loops · 48 virtual layers)** | `62.5 tok/s` | `93.1–95.4 tok/s` | **`97.8 tok/s`** (`10.23 ms/tok`) | Matches Dory 4B default `K=2` pass count |
| **Ouro 2.6B W4G64 (`K=4` loops · 192 virtual layers)** | `21.4 tok/s` | `29.2–30.5 tok/s` | **`~30.5 tok/s`** (`~32.8 ms/tok`) | All 48/48 layers + W5 `lm_head` on 6 GB GPU |
| **Ouro 2.6B W4G64 (`K=2` loops · 96 virtual layers)** | `31.3 tok/s` | `48.9–54.6 tok/s` | **`55.0 tok/s`** (`18.19 ms/tok`) | Full-GPU CUDA Graph |

### Kernel-Level Comparison: CUDA `v9` vs. Pure-Rattle SM 7.5 vs. PyTorch
| Kernel (`Ouro` Shapes) | Parity (`max_diff`) | PyTorch | CUDA (`ouro_cuda_v9.dll`) | Pure-Rattle SM 7.5 (`.cubin`) |
|---|---:|---:|---:|---:|
| **RMSNorm (`H=2048`)** | `0.000000` | `142.0 µs` | **`122.8 µs`** | **`69.9–137.2 µs`** (up to `2.32×` vs PyTorch) |
| **SwiGLU (`I=5632`)** | `0.000000` | `256.3 µs` | — | **`120.5 µs`** (**2.13×–2.84×** vs PyTorch) |
| **FP16 GEMV (`11264×2048`)** | `0.000488` | `0.578 ms` (`79.8 GB/s`) | **`0.576 ms`** (`80.1 GB/s`) | **`0.587 ms`** (`78.6 GB/s`, within 1.5% of cuBLAS) |
| **W4G64 `lm_head` (`49152×2048`)** | `0.00101` | — | **`0.2355 ms`** (**`240.5 GB/s`**) | — |
| **W4G64 `o_proj` (`2048×2048`)** | `0.00101` | — | **`0.0251 ms`** (**3.8×** vs v7) | — |
| **W4G64 `down_proj` (`2048×5632`)** | `0.00282` | — | **`0.0419 ms`** (**1.25×** vs v7) | — |
| **W4G64 `gate_up` (`11264×2048`)** | `0.0034–0.0088` | — | **`0.0555 ms`** (**`233.9 GB/s`**) | `0.633 ms` (`0.29×` — Rattle MIR PTX register spill) |
| **CPU-offload FP16 prefill (`q=512`, `11264×2048`)** | `0.001953` | `1,454–2,184 ms` | **`29.3–46.8 ms`** (**31×–74.5×** faster) | CPU FP32 MKL fallback: `198.4 ms` (`7.33×`) |

> **Honest Tradeoff on Pure-Rattle PTX:** Pure-Rattle SM 7.5 kernels already match or beat PyTorch/cuBLAS on `RMSNorm`, `SwiGLU`, and `FP16 GEMV`, while CUDA C++ remains ~3× faster on complex quantized W4/W5 bit-unpacking inner loops due to Rattle's MIR PTX register allocator spilling to `.local`. Pure-Rattle mode is opt-in via `DORY_OURO_RATTLE_PTX=1`.

---

## Repository Structure

```text
├── dory-chat/                   # Full Dory Chat framework (Node.js + HTML/JS + Ouro server + tests)
│   ├── server.cjs               # Loopback HTTP server, hot-load hooks, /workers & /workers/close
│   ├── engine.js                # Process manager, VRAM/context planner, zombie reaper
│   ├── agent.cjs                # Tool loop, autonomous mode, streaming & tool-drafting UI
│   ├── deferred-tools.cjs       # Single-tool deferred MCP routing with relevantHint()
│   ├── dory-workers.cjs / .js   # Worker monitor + interactive Close Zombie Workers UI
│   ├── midchat-hotload.cjs      # Safe in-process mid-chat backend hot-loader + rollback
│   ├── ouro-server.py           # OpenAI-compatible Ouro 1.4B/2.6B CUDA Graph inference server
│   ├── native/ouro_cuda.cu      # CUDA sm_75 + AVX2/F16C kernel source (v9)
│   └── test/                    # Automated Node test suites (180+ unit & integration tests)
├── rattle-sm75-ptx/             # Pure-Rattle SM 7.5 Ouro kernels, generated PTX, & compiler patches
├── scripts/build_ouro_cuda.ps1  # 1-command Windows NVCC build script for ouro_cuda_v9.dll
└── benchmarks/                  # Reproducible kernel parity & speed benchmark
```

Prebuilt Windows `sm_75` binaries (`ouro_cuda_v9.dll`, `ouro_rattle_sm75.cubin`, `DoryRattle.exe`, `DoryHotloadRattle.exe`) with `SHA256SUMS.txt` are hosted on HuggingFace: **[ScAGI/dory-ouro-fast-inference](https://huggingface.co/ScAGI/dory-ouro-fast-inference)**.

---

## Quick Start (Windows + NVIDIA CUDA)

1. **Build `ouro_cuda_v9.dll`** (or download prebuilt `binaries/ouro_cuda_v9.dll` from HuggingFace into `dory-chat/native/`):
   ```powershell
   .\scripts\build_ouro_cuda.ps1 -Arch sm_75 -OutName ouro_cuda_v9.dll
   ```
2. **Download official ByteDance Ouro checkpoints** (`ByteDance/Ouro-1.4B-Thinking` and/or `ByteDance/Ouro-2.6B-Thinking`) and point env vars (or default `~/Downloads/Ouro-Thinking-1.4B` & `~/Downloads/Ouro-Thinking-2.6B`):
   ```powershell
   $env:DORY_OURO_14B_DIR = "C:\path\to\Ouro-Thinking-1.4B"
   $env:DORY_OURO_26B_DIR = "C:\path\to\Ouro-Thinking-2.6B"
   $env:DORY_OURO_PYTHON  = "C:\path\to\venv\Scripts\python.exe"  # Python 3.12 + PyTorch CUDA + safetensors + transformers
   ```
3. **Run tests & start Dory Chat (loopback `http://127.0.0.1:18473`):**
   ```powershell
   node dory-chat\test\t_ouro.cjs
   node dory-chat\server.cjs
   ```

## Security & Privacy
- Loopback-only (`127.0.0.1`) by default; `ouro-server.py` refuses non-loopback `--host` arguments.
- All personal credentials, API tokens, chat histories, private domains, and LAN IPs have been stripped from this public release; MCP connections and optional Jetson SSH tunnels are configured purely via local user settings or environment variables (`JETSON_WIFI_HOST`, `JETSON_SSH_USER`, `JETSON_SSH_KEY`).

## License
Apache-2.0. Official Ouro model weights remain subject to ByteDance's Apache-2.0 model license.
