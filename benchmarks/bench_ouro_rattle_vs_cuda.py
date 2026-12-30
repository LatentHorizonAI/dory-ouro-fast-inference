#!/usr/bin/env python3
"""Head-to-head parity + speed benchmark on real Ouro-Thinking-1.4B Layer 0 weights:
1. PyTorch baseline (FP16 / bitsandbytes NF4 / CPU FP16)
2. Pure-Rattle compiled SM 7.5 CUBIN (ouro_rattle_sm75.cubin via upgraded emit_ptx_ouro.exe)
3. Hand-tuned CUDA v6 vs v7 (ouro_cuda_v6.dll vs ouro_cuda_v7.dll)
4. CPU-offloaded layer prefill: PyTorch CPU FP16 vs GPU-Streamed TC Prefill vs CPU FP32 MKL
"""
import ctypes
import hashlib
import math
import time
from pathlib import Path
import torch
import torch.nn.functional as F
from safetensors import safe_open

NATIVE = Path(r"dory-chat\native")
OURO14 = Path(r"Ouro-Thinking-1.4B\model.safetensors")

torch.manual_seed(42)
dev = torch.device("cuda:0")
_ = torch.empty(1, device=dev)
stream = ctypes.c_void_p(torch.cuda.current_stream(dev).cuda_stream)

dll_v6 = ctypes.CDLL(str(NATIVE / "ouro_cuda_v6.dll"))
dll_v7 = ctypes.CDLL(str(NATIVE / "ouro_cuda_v7.dll"))
print(f"DLL versions: v6={dll_v6.ouro_cuda_version()}, v7={dll_v7.ouro_cuda_version()}")

# Load pure-Rattle SM 7.5 CUBIN via nvcuda.dll
cu = ctypes.WinDLL("nvcuda.dll")
cu.cuModuleLoadData.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
cu.cuModuleLoadData.restype = ctypes.c_int
cu.cuModuleGetFunction.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, ctypes.c_char_p]
cu.cuModuleGetFunction.restype = ctypes.c_int
cu.cuLaunchKernel.argtypes = [
    ctypes.c_void_p,
    ctypes.c_uint, ctypes.c_uint, ctypes.c_uint,
    ctypes.c_uint, ctypes.c_uint, ctypes.c_uint,
    ctypes.c_uint, ctypes.c_void_p,
    ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p,
]
cu.cuLaunchKernel.restype = ctypes.c_int

cubin_bytes = (NATIVE / "ouro_rattle_sm75.cubin").read_bytes()
cubin_sha = hashlib.sha256(cubin_bytes).hexdigest()
cubin_buf = ctypes.create_string_buffer(cubin_bytes, len(cubin_bytes))
mod = ctypes.c_void_p()
assert cu.cuModuleLoadData(ctypes.byref(mod), cubin_buf) == 0
r_fns = {}
for nm in ("ouro_rattle_rmsnorm_f16", "ouro_rattle_rmsnorm_add_f16", "ouro_rattle_swiglu_f16", "ouro_rattle_w4g64_gemv_f16", "ouro_rattle_fp16_gemv_f16"):
    fn = ctypes.c_void_p()
    assert cu.cuModuleGetFunction(ctypes.byref(fn), mod, nm.encode("ascii")) == 0
    r_fns[nm] = fn
print(f"Loaded pure-Rattle SM75 cubin: {len(cubin_bytes)} B, sha256={cubin_sha[:16]}")

def r_launch(name, grid, block, shmem, args):
    ptrs = (ctypes.c_void_p * len(args))(*[ctypes.cast(ctypes.byref(a), ctypes.c_void_p) for a in args])
    rc = cu.cuLaunchKernel(r_fns[name], grid[0], grid[1], grid[2], block[0], block[1], block[2], shmem, stream, ptrs, None)
    assert rc == 0, f"cuLaunchKernel({name}) failed: {rc}"

def bench_gpu(fn, warmup=30, iters=200):
    for _ in range(warmup):
        fn()
    torch.cuda.synchronize()
    ev0, ev1 = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
    ev0.record()
    for _ in range(iters):
        fn()
    ev1.record()
    torch.cuda.synchronize()
    return ev0.elapsed_time(ev1) / iters

# Load real Ouro-Thinking-1.4B Layer 0 weights
with safe_open(str(OURO14), framework="pt", device="cpu") as f:
    w_gate = f.get_tensor("model.layers.0.mlp.gate_proj.weight")
    w_up = f.get_tensor("model.layers.0.mlp.up_proj.weight")
    w_gu_cpu = torch.cat([w_gate, w_up], dim=0).to(torch.float16).contiguous()  # [11264, 2048]
    w_norm_gpu = f.get_tensor("model.layers.0.input_layernorm.weight").to(dev, torch.float16).contiguous()

N, K = w_gu_cpu.shape
w_gu_gpu = w_gu_cpu.to(dev)
x_h = torch.randn(K, device=dev, dtype=torch.float16) * 0.5
x_gu = torch.randn(2 * 5632, device=dev, dtype=torch.float16) * 0.5

# 1. RMSNorm parity & speed
ref_rms = F.rms_norm(x_h.float(), (K,), w_norm_gpu.float(), 1e-6).half()
out_cuda_rms = torch.empty_like(x_h)
out_rat_rms = torch.empty_like(x_h)
assert dll_v7.ouro_rmsnorm_f16(ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(w_norm_gpu.data_ptr()), ctypes.c_void_p(out_cuda_rms.data_ptr()), K, ctypes.c_float(1e-6), stream) == 0
r_launch("ouro_rattle_rmsnorm_f16", (1, 1, 1), (256, 1, 1), 32, [ctypes.c_uint64(x_h.data_ptr()), ctypes.c_uint64(w_norm_gpu.data_ptr()), ctypes.c_uint64(out_rat_rms.data_ptr()), ctypes.c_uint32(K), ctypes.c_float(1e-6)])
torch.cuda.synchronize()
print(f"\n[RMSNorm H={K}]")
print(f"  CUDA v7 max_diff={float((out_cuda_rms - ref_rms).abs().max()):.6f}")
print(f"  Rattle  max_diff={float((out_rat_rms - ref_rms).abs().max()):.6f}")
t_pt_rms = bench_gpu(lambda: F.rms_norm(x_h, (K,), w_norm_gpu, 1e-6))
t_cu_rms = bench_gpu(lambda: dll_v7.ouro_rmsnorm_f16(ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(w_norm_gpu.data_ptr()), ctypes.c_void_p(out_cuda_rms.data_ptr()), K, ctypes.c_float(1e-6), stream))
t_rt_rms = bench_gpu(lambda: r_launch("ouro_rattle_rmsnorm_f16", (1, 1, 1), (256, 1, 1), 32, [ctypes.c_uint64(x_h.data_ptr()), ctypes.c_uint64(w_norm_gpu.data_ptr()), ctypes.c_uint64(out_rat_rms.data_ptr()), ctypes.c_uint32(K), ctypes.c_float(1e-6)]))
print(f"  Latency: PyTorch={t_pt_rms*1000:.2f} us | CUDA v7={t_cu_rms*1000:.2f} us | Rattle SM75={t_rt_rms*1000:.2f} us ({t_pt_rms/t_rt_rms:.2f}x vs PyTorch)")

# 2. SwiGLU parity & speed
I = 5632
ref_swiglu = (F.silu(x_gu[:I].float()) * x_gu[I:].float()).half()
out_rat_sw = torch.empty(I, device=dev, dtype=torch.float16)
r_launch("ouro_rattle_swiglu_f16", (((I // 2) + 255) // 256, 1, 1), (256, 1, 1), 0, [ctypes.c_uint64(x_gu.data_ptr()), ctypes.c_uint64(out_rat_sw.data_ptr()), ctypes.c_uint32(I)])
torch.cuda.synchronize()
t_pt_sw = bench_gpu(lambda: F.silu(x_gu[:I]) * x_gu[I:])
t_rt_sw = bench_gpu(lambda: r_launch("ouro_rattle_swiglu_f16", (((I // 2) + 255) // 256, 1, 1), (256, 1, 1), 0, [ctypes.c_uint64(x_gu.data_ptr()), ctypes.c_uint64(out_rat_sw.data_ptr()), ctypes.c_uint32(I)]))
print(f"\n[SwiGLU I={I}]")
print(f"  Rattle  max_diff={float((out_rat_sw - ref_swiglu).abs().max()):.6f}")
print(f"  Latency: PyTorch={t_pt_sw*1000:.2f} us | Rattle SM75={t_rt_sw*1000:.2f} us ({t_pt_sw/t_rt_sw:.2f}x vs PyTorch)")

# 3. Unquantized FP16 GEMV [11264 x 2048]
ref_fp16 = F.linear(x_h.unsqueeze(0), w_gu_gpu).squeeze(0)
y_v6 = torch.empty(N, device=dev, dtype=torch.float16)
y_v7 = torch.empty(N, device=dev, dtype=torch.float16)
y_rt = torch.empty(N, device=dev, dtype=torch.float16)
dll_v6.ouro_fp16_gemv(ctypes.c_void_p(w_gu_gpu.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y_v6.data_ptr()), N, K, 0, stream)
dll_v7.ouro_fp16_gemv(ctypes.c_void_p(w_gu_gpu.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y_v7.data_ptr()), N, K, 0, stream)
r_launch("ouro_rattle_fp16_gemv_f16", ((N + 7) // 8, 1, 1), (128, 1, 1), K * 2, [ctypes.c_uint64(w_gu_gpu.data_ptr()), ctypes.c_uint64(x_h.data_ptr()), ctypes.c_uint64(y_rt.data_ptr()), ctypes.c_uint32(N), ctypes.c_uint32(K)])
torch.cuda.synchronize()
fp16_bytes = N * K * 2
t_pt_f16 = bench_gpu(lambda: F.linear(x_h.unsqueeze(0), w_gu_gpu))
t_v6_f16 = bench_gpu(lambda: dll_v6.ouro_fp16_gemv(ctypes.c_void_p(w_gu_gpu.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y_v6.data_ptr()), N, K, 0, stream))
t_v7_f16 = bench_gpu(lambda: dll_v7.ouro_fp16_gemv(ctypes.c_void_p(w_gu_gpu.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y_v7.data_ptr()), N, K, 0, stream))
t_rt_f16 = bench_gpu(lambda: r_launch("ouro_rattle_fp16_gemv_f16", ((N + 7) // 8, 1, 1), (128, 1, 1), K * 2, [ctypes.c_uint64(w_gu_gpu.data_ptr()), ctypes.c_uint64(x_h.data_ptr()), ctypes.c_uint64(y_rt.data_ptr()), ctypes.c_uint32(N), ctypes.c_uint32(K)]))
print(f"\n[FP16 GEMV {N}x{K} ({fp16_bytes/1e6:.2f} MB)]")
print(f"  max_diff vs PyTorch: v7={float((y_v7 - ref_fp16).abs().max()):.6f} | Rattle={float((y_rt - ref_fp16).abs().max()):.6f}")
print(f"  PyTorch cuBLAS: {t_pt_f16:.4f} ms ({fp16_bytes/t_pt_f16/1e6:.1f} GB/s)")
print(f"  CUDA v6 (1row): {t_v6_f16:.4f} ms ({fp16_bytes/t_v6_f16/1e6:.1f} GB/s)")
print(f"  CUDA v7 (2row): {t_v7_f16:.4f} ms ({fp16_bytes/t_v7_f16/1e6:.1f} GB/s)")
print(f"  Rattle SM75:    {t_rt_f16:.4f} ms ({fp16_bytes/t_rt_f16/1e6:.1f} GB/s)")

# 4. W4G64 GEMV [11264 x 2048]
qw4 = torch.empty((N, K // 8), device=dev, dtype=torch.int32)
sz4 = torch.empty((N, K // 64, 2), device=dev, dtype=torch.float16)
assert dll_v7.ouro_quantize_w4g64_f16(ctypes.c_void_p(w_gu_gpu.data_ptr()), ctypes.c_void_p(qw4.data_ptr()), ctypes.c_void_p(sz4.data_ptr()), N, K, stream) == 0
w_deq4 = torch.empty_like(w_gu_gpu)
assert dll_v7.ouro_dequant_w4g64_f16(ctypes.c_void_p(qw4.data_ptr()), ctypes.c_void_p(sz4.data_ptr()), ctypes.c_void_p(w_deq4.data_ptr()), N, K, stream) == 0
ref_w4 = F.linear(x_h.unsqueeze(0), w_deq4).squeeze(0)
y4_v6 = torch.empty(N, device=dev, dtype=torch.float16)
y4_v7 = torch.empty(N, device=dev, dtype=torch.float16)
y4_rt = torch.empty(N, device=dev, dtype=torch.float16)
dll_v6.ouro_w4g64_gemv_f16(ctypes.c_void_p(qw4.data_ptr()), ctypes.c_void_p(sz4.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y4_v6.data_ptr()), N, K, stream)
dll_v7.ouro_w4g64_gemv_f16(ctypes.c_void_p(qw4.data_ptr()), ctypes.c_void_p(sz4.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y4_v7.data_ptr()), N, K, stream)
shmem_w4 = K * 2 + (K // 32) * 4
r_launch("ouro_rattle_w4g64_gemv_f16", ((N + 7) // 8, 1, 1), (128, 1, 1), shmem_w4, [ctypes.c_uint64(qw4.data_ptr()), ctypes.c_uint64(sz4.data_ptr()), ctypes.c_uint64(x_h.data_ptr()), ctypes.c_uint64(y4_rt.data_ptr()), ctypes.c_uint32(N), ctypes.c_uint32(K)])
torch.cuda.synchronize()
w4_bytes = qw4.numel() * 4 + sz4.numel() * 2
t_v6_w4 = bench_gpu(lambda: dll_v6.ouro_w4g64_gemv_f16(ctypes.c_void_p(qw4.data_ptr()), ctypes.c_void_p(sz4.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y4_v6.data_ptr()), N, K, stream))
t_v7_w4 = bench_gpu(lambda: dll_v7.ouro_w4g64_gemv_f16(ctypes.c_void_p(qw4.data_ptr()), ctypes.c_void_p(sz4.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y4_v7.data_ptr()), N, K, stream))
t_rt_w4 = bench_gpu(lambda: r_launch("ouro_rattle_w4g64_gemv_f16", ((N + 7) // 8, 1, 1), (128, 1, 1), shmem_w4, [ctypes.c_uint64(qw4.data_ptr()), ctypes.c_uint64(sz4.data_ptr()), ctypes.c_uint64(x_h.data_ptr()), ctypes.c_uint64(y4_rt.data_ptr()), ctypes.c_uint32(N), ctypes.c_uint32(K)]))
print(f"\n[W4G64 4-bit GEMV {N}x{K} ({w4_bytes/1e6:.2f} MB)]")
print(f"  parity vs dequant: v7 max_diff={float((y4_v7 - ref_w4).abs().max()):.6f} | Rattle max_diff={float((y4_rt - ref_w4).abs().max()):.6f}")
print(f"  CUDA v6 (uint2/1row):      {t_v6_w4:.4f} ms ({w4_bytes/t_v6_w4/1e6:.1f} GB/s)")
print(f"  CUDA v7 (uint4/2row+xsum): {t_v7_w4:.4f} ms ({w4_bytes/t_v7_w4/1e6:.1f} GB/s) [{t_v6_w4/t_v7_w4:.2f}x vs v6]")
print(f"  Rattle SM75 (LOP3+F16x2):  {t_rt_w4:.4f} ms ({w4_bytes/t_rt_w4/1e6:.1f} GB/s) [{t_v6_w4/t_rt_w4:.2f}x vs v6]")

# 5. W5G64 5-bit GEMV [11264 x 2048]
ql5 = torch.empty((N, K // 8), device=dev, dtype=torch.int32)
qh5 = torch.empty((N, K // 32), device=dev, dtype=torch.int32)
sz5 = torch.empty((N, K // 64, 2), device=dev, dtype=torch.float16)
assert dll_v7.ouro_quantize_w5g64_f16(ctypes.c_void_p(w_gu_gpu.data_ptr()), ctypes.c_void_p(ql5.data_ptr()), ctypes.c_void_p(qh5.data_ptr()), ctypes.c_void_p(sz5.data_ptr()), N, K, stream) == 0
w_deq5 = torch.empty_like(w_gu_gpu)
assert dll_v7.ouro_dequant_w5g64_f16(ctypes.c_void_p(ql5.data_ptr()), ctypes.c_void_p(qh5.data_ptr()), ctypes.c_void_p(sz5.data_ptr()), ctypes.c_void_p(w_deq5.data_ptr()), N, K, stream) == 0
ref_w5 = F.linear(x_h.unsqueeze(0), w_deq5).squeeze(0)
y5_v6 = torch.empty(N, device=dev, dtype=torch.float16)
y5_v7 = torch.empty(N, device=dev, dtype=torch.float16)
dll_v6.ouro_w5g64_gemv_f16(ctypes.c_void_p(ql5.data_ptr()), ctypes.c_void_p(qh5.data_ptr()), ctypes.c_void_p(sz5.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y5_v6.data_ptr()), N, K, stream)
dll_v7.ouro_w5g64_gemv_f16(ctypes.c_void_p(ql5.data_ptr()), ctypes.c_void_p(qh5.data_ptr()), ctypes.c_void_p(sz5.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y5_v7.data_ptr()), N, K, stream)
torch.cuda.synchronize()
w5_bytes = ql5.numel() * 4 + qh5.numel() * 4 + sz5.numel() * 2
t_v6_w5 = bench_gpu(lambda: dll_v6.ouro_w5g64_gemv_f16(ctypes.c_void_p(ql5.data_ptr()), ctypes.c_void_p(qh5.data_ptr()), ctypes.c_void_p(sz5.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y5_v6.data_ptr()), N, K, stream))
t_v7_w5 = bench_gpu(lambda: dll_v7.ouro_w5g64_gemv_f16(ctypes.c_void_p(ql5.data_ptr()), ctypes.c_void_p(qh5.data_ptr()), ctypes.c_void_p(sz5.data_ptr()), ctypes.c_void_p(x_h.data_ptr()), ctypes.c_void_p(y5_v7.data_ptr()), N, K, stream))
print(f"\n[W5G64 5-bit GEMV {N}x{K} ({w5_bytes/1e6:.2f} MB)]")
print(f"  parity vs dequant: v7 max_diff={float((y5_v7 - ref_w5).abs().max()):.6f}")
print(f"  CUDA v6 (uint2/1row):      {t_v6_w5:.4f} ms ({w5_bytes/t_v6_w5/1e6:.1f} GB/s)")
print(f"  CUDA v7 (uint4/2row+xsum): {t_v7_w5:.4f} ms ({w5_bytes/t_v7_w5/1e6:.1f} GB/s) [{t_v6_w5/t_v7_w5:.2f}x vs v6]")

# 6. CPU GEMV (decode) & CPU-offloaded Prefill (q_len=512)
x_cpu = x_h.cpu().contiguous()
ref_cpu = F.linear(x_cpu.float(), w_gu_cpu.float()).half()
yc_v6 = torch.empty(N, dtype=torch.float16)
yc_v7 = torch.empty(N, dtype=torch.float16)
dll_v6.ouro_cpu_fp16_gemv(ctypes.c_void_p(w_gu_cpu.data_ptr()), ctypes.c_void_p(x_cpu.data_ptr()), ctypes.c_void_p(yc_v6.data_ptr()), N, K)
dll_v7.ouro_cpu_fp16_gemv(ctypes.c_void_p(w_gu_cpu.data_ptr()), ctypes.c_void_p(x_cpu.data_ptr()), ctypes.c_void_p(yc_v7.data_ptr()), N, K)
def bench_cpu(fn, warmup=3, iters=15):
    for _ in range(warmup): fn()
    t0 = time.perf_counter()
    for _ in range(iters): fn()
    return (time.perf_counter() - t0) * 1000.0 / iters
tc_pt = bench_cpu(lambda: F.linear(x_cpu.unsqueeze(0), w_gu_cpu), 2, 10)
tc_v6 = bench_cpu(lambda: dll_v6.ouro_cpu_fp16_gemv(ctypes.c_void_p(w_gu_cpu.data_ptr()), ctypes.c_void_p(x_cpu.data_ptr()), ctypes.c_void_p(yc_v6.data_ptr()), N, K))
tc_v7 = bench_cpu(lambda: dll_v7.ouro_cpu_fp16_gemv(ctypes.c_void_p(w_gu_cpu.data_ptr()), ctypes.c_void_p(x_cpu.data_ptr()), ctypes.c_void_p(yc_v7.data_ptr()), N, K))
print(f"\n[CPU FP16 GEMV decode {N}x{K}]")
print(f"  v7 max_diff={float((yc_v7 - ref_cpu).abs().max()):.6f}")
print(f"  PyTorch CPU FP16: {tc_pt:.3f} ms | AVX2 v6 (1row): {tc_v6:.3f} ms | AVX2 v7 (4row): {tc_v7:.3f} ms ({tc_pt/tc_v7:.2f}x vs PyTorch)")

x_pre = torch.randn((1, 512, K), dtype=torch.float16) * 0.5
t_pre_cpu_f16 = bench_cpu(lambda: F.linear(x_pre, w_gu_cpu), 1, 2)
t_pre_cpu_f32 = bench_cpu(lambda: F.linear(x_pre.float(), w_gu_cpu.float()).half(), 1, 3)
w_scratch = torch.empty((N, K), device=dev, dtype=torch.float16)
def gpu_stream_prefill():
    w_scratch.copy_(w_gu_cpu)
    out = F.linear(x_pre.to(dev), w_scratch).cpu()
    torch.cuda.synchronize()
    return out
t_pre_gpu_stream = bench_cpu(gpu_stream_prefill, 2, 10)
out_pre_ref = F.linear(x_pre.float(), w_gu_cpu.float()).half()
out_pre_gpu = gpu_stream_prefill()
print(f"\n[CPU-Offloaded Layer Prefill q_len=512, {N}x{K} (44 MB weight)]")
print(f"  GPU-stream max_diff={float((out_pre_gpu - out_pre_ref).abs().max()):.6f}")
print(f"  PyTorch CPU FP16 (old):   {t_pre_cpu_f16:.2f} ms")
print(f"  CPU FP32 MKL fallback:    {t_pre_cpu_f32:.2f} ms ({t_pre_cpu_f16/t_pre_cpu_f32:.2f}x faster)")
print(f"  GPU-Streamed TC prefill:  {t_pre_gpu_stream:.2f} ms ({t_pre_cpu_f16/t_pre_gpu_stream:.2f}x faster!)")
