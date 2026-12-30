"""Loopback-only OpenAI-compatible inference server for ByteDance Ouro Thinking models.

Loads official HuggingFace safetensors directories directly (read-only, offline) without
executing remote code or modifying the model directories. Implements exact OuroForCausalLM
forward math (Sandwich RMSNorm, RoPE, Universal Transformer recurrence with per-UT-step KV
cache, optional early-exit gate) using existing local PyTorch + bitsandbytes + tokenizers.
Supports 4-bit NF4 and unquantized 16-bit (FP16 converted from BF16 checkpoint for Turing
sm_75, or optional emulated BF16) with safe hybrid GPU/CPU layer offloading and CPU fallback.
"""
from __future__ import annotations

import argparse
import ctypes
import gc
import hashlib
import hmac
import json
import math
import os
import re
import signal
import struct
import sys
import threading
import time
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Optional

sys.dont_write_bytecode = True
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
INCOMPLETE_SUFFIXES = (".lock", ".incomplete", ".crdownload", ".partial", ".tmp")
MAX_BODY_BYTES = 8 * 1024 * 1024
PREFILL_CHUNK = 256
KV_GROW_CHUNK = 256
VRAM_RESERVE_MIB = 800.0
VRAM_KV_MIN_FREE_MIB = 128.0
RAM_RESERVE_MIB = 768.0
RAM_KV_MIN_FREE_MIB = 512.0


def _prevalidate_cli(argv: list[str]) -> None:
    if "--host" in argv:
        idx = argv.index("--host")
        if idx + 1 < len(argv) and argv[idx + 1].lower() not in LOOPBACK_HOSTS:
            sys.stderr.write(f"[ouro-server] Refusing non-loopback host: {argv[idx + 1]}\n")
            sys.stderr.flush()
            raise SystemExit(2)


if __name__ == "__main__":
    _prevalidate_cli(sys.argv[1:])

import torch
import torch.nn as nn
import torch.nn.functional as F
from safetensors import safe_open
from transformers import AutoTokenizer

try:
    import bitsandbytes as bnb
except Exception:
    bnb = None

_OURO_DLL: Optional[ctypes.CDLL] = None
_OURO_DLL_VERSION: int = 0
if os.environ.get("DORY_OURO_CUDA_DLL", "1") != "0":
    _native_dir = Path(__file__).resolve().parent / "native"
    for _dll_name, _min_ver in (("ouro_cuda_v9.dll", 7509), ("ouro_cuda_v8.dll", 7508), ("ouro_cuda_v7.dll", 7507), ("ouro_cuda_v6.dll", 7506), ("ouro_cuda.dll", 7506)):
        _dll_path = _native_dir / _dll_name
        if _dll_path.is_file():
            try:
                _cand = ctypes.CDLL(str(_dll_path))
                _ver = int(_cand.ouro_cuda_version())
                if _ver >= _min_ver:
                    _OURO_DLL = _cand
                    _OURO_DLL_VERSION = _ver
                    break
            except Exception:
                continue


class _RattleOuroPTX:
    """Optional pure-Rattle SM 7.5 PTX/CUBIN runner loaded via CUDA Driver API (nvcuda.dll)."""

    _instance: Optional["_RattleOuroPTX"] = None
    _attempted: bool = False

    def __init__(self, cubin_path: Path):
        if os.name != "nt" or not cubin_path.is_file():
            raise RuntimeError("Rattle Ouro SM75 cubin unavailable")
        torch.cuda.init()
        _ = torch.empty(1, device="cuda")
        self.cu = ctypes.WinDLL("nvcuda.dll")
        self.cu.cuModuleLoadData.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
        self.cu.cuModuleLoadData.restype = ctypes.c_int
        self.cu.cuModuleGetFunction.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, ctypes.c_char_p]
        self.cu.cuModuleGetFunction.restype = ctypes.c_int
        self.cu.cuLaunchKernel.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint, ctypes.c_uint, ctypes.c_uint,
            ctypes.c_uint, ctypes.c_uint, ctypes.c_uint,
            ctypes.c_uint, ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p,
        ]
        self.cu.cuLaunchKernel.restype = ctypes.c_int
        raw = cubin_path.read_bytes()
        self.sha256 = hashlib.sha256(raw).hexdigest()
        self._buf = ctypes.create_string_buffer(raw, len(raw))
        self.module = ctypes.c_void_p()
        rc = self.cu.cuModuleLoadData(ctypes.byref(self.module), self._buf)
        if rc != 0:
            raise RuntimeError(f"cuModuleLoadData failed: {rc}")
        self.fns: dict[str, ctypes.c_void_p] = {}
        for name in (
            "ouro_rattle_rmsnorm_f16",
            "ouro_rattle_rmsnorm_add_f16",
            "ouro_rattle_swiglu_f16",
            "ouro_rattle_w4g64_gemv_f16",
            "ouro_rattle_fp16_gemv_f16",
        ):
            fn = ctypes.c_void_p()
            rc = self.cu.cuModuleGetFunction(ctypes.byref(fn), self.module, name.encode("ascii"))
            if rc != 0:
                raise RuntimeError(f"cuModuleGetFunction({name}) failed: {rc}")
            self.fns[name] = fn

    @classmethod
    def maybe_get(cls) -> Optional["_RattleOuroPTX"]:
        if os.environ.get("DORY_OURO_RATTLE_PTX", "0") != "1":
            return None
        if not cls._attempted:
            cls._attempted = True
            cubin = Path(__file__).resolve().parent / "native" / "ouro_rattle_sm75.cubin"
            try:
                cls._instance = cls(cubin)
                log(f"Loaded pure-Rattle Ouro SM75 cubin ({cubin.name}, sha256={cls._instance.sha256[:12]})")
            except Exception as exc:
                log(f"Pure-Rattle Ouro cubin skipped: {exc}")
                cls._instance = None
        return cls._instance

    def launch(self, name: str, grid: tuple[int, int, int], block: tuple[int, int, int], shmem: int, args: list[Any], stream: Any) -> int:
        ptrs = (ctypes.c_void_p * len(args))(*[ctypes.cast(ctypes.byref(a), ctypes.c_void_p) for a in args])
        return int(self.cu.cuLaunchKernel(
            self.fns[name], grid[0], grid[1], grid[2], block[0], block[1], block[2], shmem, stream, ptrs, None
        ))


class _OuroGpuLayerDesc(ctypes.Structure):
    _fields_ = [
        ("qkv_w", ctypes.c_void_p),
        ("qkv_s", ctypes.c_void_p),
        ("qkv_h", ctypes.c_void_p),
        ("o_w", ctypes.c_void_p),
        ("o_s", ctypes.c_void_p),
        ("o_h", ctypes.c_void_p),
        ("gu_w", ctypes.c_void_p),
        ("gu_s", ctypes.c_void_p),
        ("gu_h", ctypes.c_void_p),
        ("dn_w", ctypes.c_void_p),
        ("dn_s", ctypes.c_void_p),
        ("dn_h", ctypes.c_void_p),
        ("in_norm1", ctypes.c_void_p),
        ("in_norm2", ctypes.c_void_p),
        ("post_norm1", ctypes.c_void_p),
        ("post_norm2", ctypes.c_void_p),
        ("k_buf", ctypes.c_void_p),
        ("v_buf", ctypes.c_void_p),
        ("k_scale", ctypes.c_void_p),
        ("v_scale", ctypes.c_void_p),
        ("kv_cap", ctypes.c_int),
        ("weight_mode", ctypes.c_int),
        ("kv_is_int8", ctypes.c_int),
        ("kv_on_gpu", ctypes.c_int),
    ]


def log(msg: str) -> None:
    sys.stderr.write(f"[ouro-server] {msg}\n")
    sys.stderr.flush()


def free_ram_mib() -> Optional[float]:
    if os.name == "nt":
        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]
        st = MEMORYSTATUSEX()
        st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
            return st.ullAvailPhys / 1048576.0
    return None


def free_vram_mib(device_index: int = 0) -> Optional[float]:
    if not torch.cuda.is_available():
        return None
    try:
        free_b, _ = torch.cuda.mem_get_info(device_index)
        return free_b / 1048576.0
    except Exception:
        return None


def available_vram_mib(device_index: int = 0) -> Optional[float]:
    if not torch.cuda.is_available():
        return None
    try:
        free_b, _ = torch.cuda.mem_get_info(device_index)
        cached_free_b = max(0, torch.cuda.memory_reserved(device_index) - torch.cuda.memory_allocated(device_index))
        return (free_b + cached_free_b) / 1048576.0
    except Exception:
        return None


def dtype_label(dt: torch.dtype) -> str:
    if dt == torch.float16:
        return "FP16"
    if dt == torch.bfloat16:
        return "BF16"
    if dt == torch.float32:
        return "FP32"
    return str(dt).replace("torch.", "").upper()


def validate_safetensors_file(path: Path) -> dict[str, Any]:
    size = path.stat().st_size
    if size < 16:
        raise RuntimeError(f"Weight file is too small/truncated: {path.name}")
    with path.open("rb") as f:
        header_len = struct.unpack("<Q", f.read(8))[0]
        if header_len == 0 or header_len > min(size - 8, 64 * 1024 * 1024):
            raise RuntimeError(f"Invalid safetensors header length in {path.name}")
        header = json.loads(f.read(header_len).decode("utf-8"))
    if not isinstance(header, dict):
        raise RuntimeError(f"Invalid safetensors header structure in {path.name}")
    data_start = 8 + header_len
    max_end = 0
    tensor_count = 0
    for key, meta in header.items():
        if key == "__metadata__":
            continue
        if not isinstance(meta, dict) or "data_offsets" not in meta:
            raise RuntimeError(f"Malformed tensor metadata '{key}' in {path.name}")
        start, end = meta["data_offsets"]
        if start < 0 or end < start or data_start + end > size:
            raise RuntimeError(f"Incomplete or truncated safetensors payload in {path.name}")
        if end > max_end:
            max_end = end
        tensor_count += 1
    if tensor_count == 0 or data_start + max_end != size:
        raise RuntimeError(f"Safetensors file is incomplete: {path.name}")
    return header


def verify_ouro_dir(model_dir: Path) -> tuple[dict[str, Any], list[Path], str]:
    if not model_dir.is_dir():
        raise RuntimeError(f"Ouro model directory does not exist: {model_dir}")

    scan_dirs = [model_dir, model_dir / ".cache" / "huggingface" / "download"]
    for scan in scan_dirs:
        if not scan.is_dir():
            continue
        for entry in scan.iterdir():
            if entry.is_file() and entry.name.lower().endswith(INCOMPLETE_SUFFIXES):
                raise RuntimeError(
                    f"Download appears incomplete or active ({entry.name}); refusing to load incomplete weights."
                )

    for required in ("config.json", "tokenizer.json", "tokenizer_config.json"):
        p = model_dir / required
        if not p.is_file() or p.stat().st_size == 0:
            raise RuntimeError(f"Missing required model file: {required}")

    cfg = json.loads((model_dir / "config.json").read_text(encoding="utf-8"))
    if cfg.get("model_type") != "ouro" or "OuroForCausalLM" not in (cfg.get("architectures") or []):
        raise RuntimeError(f"Directory is not an OuroForCausalLM checkpoint: {model_dir}")

    single = model_dir / "model.safetensors"
    index = model_dir / "model.safetensors.index.json"
    weight_files: list[Path] = []
    if single.is_file():
        weight_files = [single]
    elif index.is_file():
        idx_data = json.loads(index.read_text(encoding="utf-8"))
        shard_names = sorted(set((idx_data.get("weight_map") or {}).values()))
        if not shard_names:
            raise RuntimeError("Empty weight_map in model.safetensors.index.json")
        for name in shard_names:
            shard = model_dir / name
            if not shard.is_file():
                raise RuntimeError(f"Missing safetensors shard (incomplete download?): {name}")
            weight_files.append(shard)
    else:
        raise RuntimeError("Missing model.safetensors weights (download may still be in progress).")

    all_keys: set[str] = set()
    dtypes: set[str] = set()
    for wf in weight_files:
        hdr = validate_safetensors_file(wf)
        for k, meta in hdr.items():
            if k == "__metadata__":
                continue
            all_keys.add(k)
            if isinstance(meta, dict) and meta.get("dtype"):
                dtypes.add(str(meta["dtype"]).upper())

    num_layers = int(cfg["num_hidden_layers"])
    required_keys = {"model.embed_tokens.weight", "model.norm.weight"}
    if not cfg.get("tie_word_embeddings", False):
        required_keys.add("lm_head.weight")
    required_keys.add(f"model.layers.{num_layers - 1}.mlp.down_proj.weight")
    missing = sorted(required_keys - all_keys)
    if missing:
        raise RuntimeError(f"Missing required Ouro tensors: {', '.join(missing[:5])}")

    ckpt_dtype = "/".join(sorted(dtypes)) if dtypes else str(cfg.get("torch_dtype") or "BF16").upper()
    return cfg, weight_files, ckpt_dtype


def estimate_layer_weight_mib(cfg: dict[str, Any], quant_mode: str) -> float:
    h = int(cfg["hidden_size"])
    inter = int(cfg["intermediate_size"])
    n_heads = int(cfg["num_attention_heads"])
    n_kv = int(cfg.get("num_key_value_heads", n_heads))
    hd = int(cfg.get("head_dim", h // n_heads))
    qkv_o = h * (n_heads * hd + 2 * n_kv * hd) + (n_heads * hd) * h
    mlp = 3 * h * inter
    norms = 4 * h
    if quant_mode in ("nf4", "w4g64", "q4"):
        return ((qkv_o + mlp) * 0.5625 + norms * 2.0) / 1048576.0
    if quant_mode in ("q5", "w5g64"):
        return ((qkv_o + mlp) * 0.6875 + norms * 2.0) / 1048576.0
    return ((qkv_o + mlp + norms) * 2.0) / 1048576.0


def estimate_embed_out_mib(cfg: dict[str, Any]) -> tuple[float, float]:
    vocab = int(cfg["vocab_size"])
    h = int(cfg["hidden_size"])
    one = (vocab * h * 2.0) / 1048576.0
    return one, (0.0 if cfg.get("tie_word_embeddings", False) else one)


def estimate_kv_per_layer_mib(cfg: dict[str, Any], loops: int, ctx_size: int, kv_mode: str) -> float:
    n_heads = int(cfg["num_attention_heads"])
    n_kv = int(cfg.get("num_key_value_heads", n_heads))
    hd = int(cfg.get("head_dim", int(cfg["hidden_size"]) // n_heads))
    bytes_per_elem = 1.03 if kv_mode == "int8" else 2.0
    # 2 (K and V) * n_kv * hd * bytes * loops * ctx_size
    return (2.0 * n_kv * hd * bytes_per_elem * loops * ctx_size) / 1048576.0


def plan_device_split(
    cfg: dict[str, Any],
    quant: str,
    kv_mode: str,
    loops: int,
    ctx_size: int,
    requested_gpu_layers: Optional[int],
    vram_budget_mib: Optional[float],
    force_cpu: bool,
) -> dict[str, Any]:
    num_layers = int(cfg["num_hidden_layers"])
    cuda_ok = torch.cuda.is_available() and not force_cpu
    use_w5_gpu = cuda_ok and quant in ("q5", "w5g64") and _OURO_DLL is not None
    use_nf4_gpu = cuda_ok and quant in ("nf4", "w4g64", "q4") and (_OURO_DLL is not None or bnb is not None)
    gpu_qmode = "q5" if use_w5_gpu else ("nf4" if use_nf4_gpu else quant)
    layer_gpu_mib = estimate_layer_weight_mib(cfg, gpu_qmode)
    layer_cpu_mib = estimate_layer_weight_mib(cfg, "fp16")
    embed_mib, lm_head_mib = estimate_embed_out_mib(cfg)
    use_w5_lm_head = (
        cuda_ok
        and gpu_qmode in ("nf4", "q5")
        and _OURO_DLL_VERSION >= 7508
        and not bool(cfg.get("tie_word_embeddings", False))
    )
    lm_head_gpu_mib = (lm_head_mib * (5.25 / 16.0)) if use_w5_lm_head else lm_head_mib
    # Plan GPU layer placement against 2K working KV (KV grows lazily in 256-tok chunks and
    # OuroKVCache.vram_hard_cap_mib spills only tail slots to CPU past 2K if physical VRAM fills),
    # so 48-layer Ouro 2.6B W4/W5 keeps all 48 layers + W5 lm_head inside a full-GPU CUDA Graph.
    kv_plan_ctx = min(ctx_size, 2048)
    kv_per_layer_mib = estimate_kv_per_layer_mib(cfg, loops, kv_plan_ctx, kv_mode)

    live_vram = free_vram_mib(0) if cuda_ok else None
    avail_vram: Optional[float] = None
    if cuda_ok:
        if live_vram is not None and vram_budget_mib is not None and vram_budget_mib > 0:
            avail_vram = min(live_vram, vram_budget_mib)
        else:
            avail_vram = vram_budget_mib if (vram_budget_mib is not None and vram_budget_mib > 0) else live_vram

    if not cuda_ok or avail_vram is None:
        gpu_layers = 0
        embed_on_gpu = False
        out_on_gpu = False
    else:
        usable = max(0.0, avail_vram - VRAM_RESERVE_MIB)
        all_gpu_need = num_layers * (layer_gpu_mib + kv_per_layer_mib) + embed_mib + lm_head_gpu_mib
        cap = num_layers if requested_gpu_layers is None else max(0, min(num_layers, requested_gpu_layers))
        if cap == num_layers and all_gpu_need <= usable:
            gpu_layers = num_layers
            embed_on_gpu = True
            out_on_gpu = True
        elif cap == 0:
            gpu_layers = 0
            embed_on_gpu = False
            out_on_gpu = False
        else:
            # During partial offload keep embed+lm_head on CPU for extra GPU layers;
            # when all layers fit, prioritize GPU lm_head (64 MiB W5) over embed_tokens (192 MiB, 4 KB/tok read).
            per_layer_total = max(1.0, layer_gpu_mib + kv_per_layer_mib)
            fit_layers = int(usable // per_layer_total)
            gpu_layers = max(0, min(cap, fit_layers))
            out_on_gpu = (gpu_layers == num_layers) and (
                num_layers * per_layer_total + lm_head_gpu_mib <= usable
            )
            embed_on_gpu = out_on_gpu and (
                num_layers * per_layer_total + lm_head_gpu_mib + embed_mib <= usable
            )

    cpu_layers = num_layers - gpu_layers
    cpu_weight_mib = (
        cpu_layers * layer_cpu_mib
        + (0.0 if embed_on_gpu else embed_mib)
        + (0.0 if out_on_gpu else lm_head_mib)
    )
    min_cpu_kv_mib = estimate_kv_per_layer_mib(cfg, loops, min(ctx_size, KV_GROW_CHUNK), kv_mode) * cpu_layers
    avail_ram = free_ram_mib()
    if avail_ram is not None and (cpu_weight_mib + min_cpu_kv_mib + RAM_RESERVE_MIB) > avail_ram:
        raise RuntimeError(
            f"Insufficient free system RAM for CPU offload ({cpu_weight_mib + min_cpu_kv_mib:.0f} MiB needed + "
            f"{RAM_RESERVE_MIB:.0f} MiB safety headroom, {avail_ram:.0f} MiB available). Close other apps or use 4-bit NF4."
        )

    return {
        "cuda_ok": cuda_ok,
        "use_nf4_gpu": use_nf4_gpu,
        "use_w5_gpu": use_w5_gpu,
        "use_w5_lm_head": bool(use_w5_lm_head and out_on_gpu),
        "gpu_layers": gpu_layers,
        "cpu_layers": cpu_layers,
        "total_layers": num_layers,
        "embed_on_gpu": embed_on_gpu,
        "out_on_gpu": out_on_gpu,
        "avail_vram_mib": avail_vram,
        "avail_ram_mib": avail_ram,
        "est_gpu_weight_mib": round(
            gpu_layers * layer_gpu_mib + (embed_mib if embed_on_gpu else 0.0) + (lm_head_gpu_mib if out_on_gpu else 0.0), 1
        ),
        "est_cpu_weight_mib": round(cpu_weight_mib, 1),
    }


class OuroRMSNorm(nn.Module):
    def __init__(self, hidden_size: int, eps: float = 1e-6):
        super().__init__()
        self.hidden_size = int(hidden_size)
        self.weight = nn.Parameter(torch.ones(hidden_size), requires_grad=False)
        self.eps = float(eps)

    def forward(self, hidden_states: torch.Tensor) -> torch.Tensor:
        if hasattr(F, "rms_norm"):
            return F.rms_norm(hidden_states, (self.hidden_size,), self.weight, self.eps)
        input_dtype = hidden_states.dtype
        x = hidden_states.to(torch.float32)
        var = x.pow(2).mean(-1, keepdim=True)
        x = x * torch.rsqrt(var + self.eps)
        return self.weight * x.to(input_dtype)


def rotate_half(x: torch.Tensor) -> torch.Tensor:
    half = x.shape[-1] // 2
    return torch.cat((-x[..., half:], x[..., :half]), dim=-1)


def apply_rotary_pos_emb(
    q: torch.Tensor, k: torch.Tensor, cos: torch.Tensor, sin: torch.Tensor
) -> tuple[torch.Tensor, torch.Tensor]:
    cos = cos.unsqueeze(1)
    sin = sin.unsqueeze(1)
    return (q * cos) + (rotate_half(q) * sin), (k * cos) + (rotate_half(k) * sin)


def repeat_kv(hidden_states: torch.Tensor, n_rep: int) -> torch.Tensor:
    if n_rep == 1:
        return hidden_states
    bsz, n_kv, slen, hd = hidden_states.shape
    return (
        hidden_states[:, :, None, :, :]
        .expand(bsz, n_kv, n_rep, slen, hd)
        .reshape(bsz, n_kv * n_rep, slen, hd)
    )


class OuroKVCache:
    """Per-UT-step KV cache that allocates each slot on its owning layer's device (CUDA or CPU)."""

    def __init__(
        self,
        num_slots: int,
        num_kv_heads: int,
        head_dim: int,
        max_seq_len: int,
        kv_mode: str = "int8",
        vram_hard_cap_mib: Optional[float] = None,
    ):
        self.num_slots = num_slots
        self.num_kv_heads = num_kv_heads
        self.head_dim = head_dim
        self.max_seq_len = max_seq_len
        self.kv_mode = kv_mode if kv_mode in ("int8", "fp16", "bf16") else "int8"
        self.vram_hard_cap_mib = vram_hard_cap_mib
        self.seq_len = 0
        self.capacity = 0
        self.k_buf: list[Optional[torch.Tensor]] = [None] * num_slots
        self.v_buf: list[Optional[torch.Tensor]] = [None] * num_slots
        self.k_scale: list[Optional[torch.Tensor]] = [None] * num_slots
        self.v_scale: list[Optional[torch.Tensor]] = [None] * num_slots
        self.slot_device: list[Optional[torch.device]] = [None] * num_slots
        self.spilled_slots: int = 0

    def _choose_device(self, device: torch.device, delta_bytes: int) -> torch.device:
        if delta_bytes <= 0:
            return device
        delta_mib = delta_bytes / 1048576.0
        if device.type == "cuda":
            dev_idx = device.index or 0
            # Guard against Windows WDDM virtual VRAM overcommit by enforcing our physical budget cap.
            if self.vram_hard_cap_mib is not None:
                alloc_mib = torch.cuda.memory_allocated(dev_idx) / 1048576.0
                if (alloc_mib + delta_mib) > self.vram_hard_cap_mib:
                    ram_avail = free_ram_mib()
                    if ram_avail is None or (ram_avail - delta_mib) >= RAM_KV_MIN_FREE_MIB:
                        return torch.device("cpu")
            avail = available_vram_mib(dev_idx)
            if avail is not None and (avail - delta_mib) < VRAM_KV_MIN_FREE_MIB:
                gc.collect()
                torch.cuda.empty_cache()
                avail = available_vram_mib(dev_idx)
            if avail is not None and (avail - delta_mib) < VRAM_KV_MIN_FREE_MIB:
                ram_avail = free_ram_mib()
                if ram_avail is None or (ram_avail - delta_mib) >= RAM_KV_MIN_FREE_MIB:
                    return torch.device("cpu")
                raise MemoryError(
                    f"VRAM ({avail:.0f} MiB free) and RAM ({ram_avail:.0f} MiB free) safety limits reached while expanding KV cache. "
                    "Use a shorter context, fewer loops, INT8 KV, or 4-bit NF4."
                )
            return device
        avail = free_ram_mib()
        if avail is not None and (avail - delta_mib) < RAM_KV_MIN_FREE_MIB:
            raise MemoryError(
                f"System RAM safety limit reached while expanding CPU KV cache ({avail:.0f} MiB free). "
                "Use a shorter context or fewer loops."
            )
        return device

    def _ensure_capacity(self, needed: int, slot: int, device: torch.device, dtype: torch.dtype) -> torch.device:
        cur = self.k_buf[slot]
        cur_cap = 0 if cur is None else cur.shape[2]
        buf_dev = self.slot_device[slot] or device
        if needed <= cur_cap and cur is not None:
            return buf_dev
        new_cap = min(self.max_seq_len, max(needed, cur_cap + KV_GROW_CHUNK))
        if self.kv_mode == "int8":
            bytes_per_tok = 2 * self.num_kv_heads * (self.head_dim * 1 + 2)
            target_dev = self._choose_device(buf_dev, bytes_per_tok * (new_cap - cur_cap))
            if target_dev.type == "cpu" and buf_dev.type == "cuda":
                self.spilled_slots += 1
                if self.spilled_slots == 1:
                    log("VRAM tight during KV growth; spilling affected KV slots safely to CPU RAM.")
            buf_dev = target_dev
            self.slot_device[slot] = buf_dev
            new_k = torch.empty((1, self.num_kv_heads, new_cap, self.head_dim), dtype=torch.int8, device=buf_dev)
            new_v = torch.empty((1, self.num_kv_heads, new_cap, self.head_dim), dtype=torch.int8, device=buf_dev)
            new_ks = torch.empty((1, self.num_kv_heads, new_cap, 1), dtype=dtype, device=buf_dev)
            new_vs = torch.empty((1, self.num_kv_heads, new_cap, 1), dtype=dtype, device=buf_dev)
            if cur is not None and self.seq_len > 0:
                new_k[:, :, : self.seq_len, :] = cur[:, :, : self.seq_len, :].to(buf_dev)
                new_v[:, :, : self.seq_len, :] = self.v_buf[slot][:, :, : self.seq_len, :].to(buf_dev)
                new_ks[:, :, : self.seq_len, :] = self.k_scale[slot][:, :, : self.seq_len, :].to(buf_dev)
                new_vs[:, :, : self.seq_len, :] = self.v_scale[slot][:, :, : self.seq_len, :].to(buf_dev)
            self.k_buf[slot] = new_k
            self.v_buf[slot] = new_v
            self.k_scale[slot] = new_ks
            self.v_scale[slot] = new_vs
        else:
            store_dtype = torch.bfloat16 if self.kv_mode == "bf16" else (torch.float16 if self.kv_mode == "fp16" else dtype)
            bytes_per_tok = 2 * self.num_kv_heads * self.head_dim * 2
            target_dev = self._choose_device(buf_dev, bytes_per_tok * (new_cap - cur_cap))
            if target_dev.type == "cpu" and buf_dev.type == "cuda":
                self.spilled_slots += 1
                if self.spilled_slots == 1:
                    log("VRAM tight during KV growth; spilling affected KV slots safely to CPU RAM.")
            buf_dev = target_dev
            self.slot_device[slot] = buf_dev
            new_k = torch.empty((1, self.num_kv_heads, new_cap, self.head_dim), dtype=store_dtype, device=buf_dev)
            new_v = torch.empty((1, self.num_kv_heads, new_cap, self.head_dim), dtype=store_dtype, device=buf_dev)
            if cur is not None and self.seq_len > 0:
                new_k[:, :, : self.seq_len, :] = cur[:, :, : self.seq_len, :].to(buf_dev)
                new_v[:, :, : self.seq_len, :] = self.v_buf[slot][:, :, : self.seq_len, :].to(buf_dev)
            self.k_buf[slot] = new_k
            self.v_buf[slot] = new_v
        if new_cap > self.capacity:
            self.capacity = new_cap
        return buf_dev

    def update(self, k: torch.Tensor, v: torch.Tensor, slot: int) -> tuple[torch.Tensor, torch.Tensor]:
        q_len = k.shape[2]
        start = self.seq_len
        end = start + q_len
        device = k.device
        dtype = k.dtype
        buf_dev = self._ensure_capacity(end, slot, device, dtype)
        if self.kv_mode == "int8":
            ks = (k.abs().amax(dim=-1, keepdim=True).clamp(min=1e-6) / 127.0).to(dtype)
            vs = (v.abs().amax(dim=-1, keepdim=True).clamp(min=1e-6) / 127.0).to(dtype)
            kq = torch.clamp(torch.round(k / ks), -127, 127).to(torch.int8)
            vq = torch.clamp(torch.round(v / vs), -127, 127).to(torch.int8)
            self.k_buf[slot][:, :, start:end, :] = kq.to(buf_dev) if buf_dev != device else kq
            self.v_buf[slot][:, :, start:end, :] = vq.to(buf_dev) if buf_dev != device else vq
            self.k_scale[slot][:, :, start:end, :] = ks.to(buf_dev) if buf_dev != device else ks
            self.v_scale[slot][:, :, start:end, :] = vs.to(buf_dev) if buf_dev != device else vs
            k_raw = self.k_buf[slot][:, :, :end, :]
            v_raw = self.v_buf[slot][:, :, :end, :]
            ks_raw = self.k_scale[slot][:, :, :end, :]
            vs_raw = self.v_scale[slot][:, :, :end, :]
            if buf_dev != device:
                k_raw = k_raw.to(device)
                v_raw = v_raw.to(device)
                ks_raw = ks_raw.to(device)
                vs_raw = vs_raw.to(device)
            k_full = k_raw.to(dtype) * ks_raw
            v_full = v_raw.to(dtype) * vs_raw
            return k_full, v_full
        store_dtype = self.k_buf[slot].dtype
        k_in = k.to(device=buf_dev, dtype=store_dtype) if (buf_dev != device or k.dtype != store_dtype) else k
        v_in = v.to(device=buf_dev, dtype=store_dtype) if (buf_dev != device or v.dtype != store_dtype) else v
        self.k_buf[slot][:, :, start:end, :] = k_in
        self.v_buf[slot][:, :, start:end, :] = v_in
        k_out = self.k_buf[slot][:, :, :end, :]
        v_out = self.v_buf[slot][:, :, :end, :]
        if buf_dev != device or store_dtype != dtype:
            k_out = k_out.to(device=device, dtype=dtype)
            v_out = v_out.to(device=device, dtype=dtype)
        return k_out, v_out

    def ensure_slot(self, needed: int, slot: int, device: torch.device, dtype: torch.dtype) -> torch.device:
        return self._ensure_capacity(needed, slot, device, dtype)

    def advance(self, n_tokens: int) -> None:
        self.seq_len += n_tokens

    def truncate(self, new_len: int) -> None:
        self.seq_len = max(0, min(self.seq_len, new_len))

    def clear(self, release: bool = False) -> None:
        self.seq_len = 0
        if release or self.capacity > 1024:
            self.capacity = 0
            self.k_buf = [None] * self.num_slots
            self.v_buf = [None] * self.num_slots
            self.k_scale = [None] * self.num_slots
            self.v_scale = [None] * self.num_slots
            self.slot_device = [None] * self.num_slots
            self.spilled_slots = 0
            if torch.cuda.is_available():
                torch.cuda.empty_cache()


class OuroW4G64Linear(nn.Module):
    """4-bit group-64 asymmetric linear using native Marlin-HFMA2 CUDA kernels (or Rattle SM75 PTX)."""

    _prefill_scratch: Optional[torch.Tensor] = None

    def __init__(
        self,
        weight_cpu: Optional[torch.Tensor],
        device: torch.device,
        packed: Optional[tuple[torch.Tensor, torch.Tensor, int, int]] = None,
    ):
        super().__init__()
        self.weight_mode = 2
        if packed is not None:
            qw_cpu, sz_cpu, out_features, in_features = packed
            self.out_features = out_features
            self.in_features = in_features
            self.register_buffer("qweight", qw_cpu.to(device=device, non_blocking=False).contiguous(), persistent=False)
            self.register_buffer("scale_zero", sz_cpu.to(device=device, non_blocking=False).contiguous(), persistent=False)
            return
        assert weight_cpu is not None
        out_features, in_features = weight_cpu.shape
        self.out_features = out_features
        self.in_features = in_features
        w_gpu = weight_cpu.to(device=device, dtype=torch.float16).contiguous()
        qweight = torch.empty((out_features, in_features // 8), device=device, dtype=torch.int32)
        scale_zero = torch.empty((out_features, in_features // 64, 2), device=device, dtype=torch.float16)
        stream = ctypes.c_void_p(torch.cuda.current_stream(device).cuda_stream)
        rc = _OURO_DLL.ouro_quantize_w4g64_f16(
            ctypes.c_void_p(w_gpu.data_ptr()),
            ctypes.c_void_p(qweight.data_ptr()),
            ctypes.c_void_p(scale_zero.data_ptr()),
            out_features,
            in_features,
            stream,
        )
        del w_gpu
        if rc != 0:
            raise RuntimeError(f"ouro_quantize_w4g64_f16 failed (cuda error {rc})")
        self.register_buffer("qweight", qweight, persistent=False)
        self.register_buffer("scale_zero", scale_zero, persistent=False)

    @classmethod
    def release_scratch(cls) -> None:
        cls._prefill_scratch = None

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        if x.dim() == 3 and x.shape[0] == 1 and x.shape[1] == 1:
            x_c = x.contiguous()
            out = torch.empty((1, 1, self.out_features), device=x.device, dtype=torch.float16)
            stream = ctypes.c_void_p(torch.cuda.current_stream(x.device).cuda_stream)
            rc = _OURO_DLL.ouro_w4g64_gemv_f16(
                ctypes.c_void_p(self.qweight.data_ptr()),
                ctypes.c_void_p(self.scale_zero.data_ptr()),
                ctypes.c_void_p(x_c.data_ptr()),
                ctypes.c_void_p(out.data_ptr()),
                self.out_features,
                self.in_features,
                stream,
            )
            if rc != 0:
                raise RuntimeError(f"ouro_w4g64_gemv_f16 failed (cuda error {rc})")
            return out
        needed = self.out_features * self.in_features
        buf = OuroW4G64Linear._prefill_scratch
        if buf is None or buf.device != x.device or buf.numel() < needed:
            buf = torch.empty(needed, device=x.device, dtype=torch.float16)
            OuroW4G64Linear._prefill_scratch = buf
        w_deq = buf[:needed].view(self.out_features, self.in_features)
        stream = ctypes.c_void_p(torch.cuda.current_stream(x.device).cuda_stream)
        rc = _OURO_DLL.ouro_dequant_w4g64_f16(
            ctypes.c_void_p(self.qweight.data_ptr()),
            ctypes.c_void_p(self.scale_zero.data_ptr()),
            ctypes.c_void_p(w_deq.data_ptr()),
            self.out_features,
            self.in_features,
            stream,
        )
        if rc != 0:
            raise RuntimeError(f"ouro_dequant_w4g64_f16 failed (cuda error {rc})")
        return F.linear(x, w_deq)


class OuroW5G64Linear(nn.Module):
    """5-bit group-64 asymmetric linear (0..31) using native Marlin-HFMA2 CUDA kernels."""

    def __init__(
        self,
        weight_cpu: Optional[torch.Tensor],
        device: torch.device,
        packed: Optional[tuple[torch.Tensor, torch.Tensor, torch.Tensor, int, int]] = None,
    ):
        super().__init__()
        self.weight_mode = 3
        if packed is not None:
            ql_cpu, qh_cpu, sz_cpu, out_features, in_features = packed
            self.out_features = out_features
            self.in_features = in_features
            self.register_buffer("qweight", ql_cpu.to(device=device, non_blocking=False).contiguous(), persistent=False)
            self.register_buffer("qhi1", qh_cpu.to(device=device, non_blocking=False).contiguous(), persistent=False)
            self.register_buffer("scale_zero", sz_cpu.to(device=device, non_blocking=False).contiguous(), persistent=False)
            return
        assert weight_cpu is not None
        out_features, in_features = weight_cpu.shape
        self.out_features = out_features
        self.in_features = in_features
        q_lo4 = torch.empty((out_features, in_features // 8), device=device, dtype=torch.int32)
        q_hi1 = torch.empty((out_features, in_features // 32), device=device, dtype=torch.int32)
        scale_zero = torch.empty((out_features, in_features // 64, 2), device=device, dtype=torch.float16)
        stream = ctypes.c_void_p(torch.cuda.current_stream(device).cuda_stream)
        # Chunk large projections (e.g. lm_head 49152x2048) to keep transient FP16 peak <= 48 MiB.
        chunk_rows = 12288 if out_features > 16384 else out_features
        for start in range(0, out_features, chunk_rows):
            end = min(out_features, start + chunk_rows)
            rows = end - start
            w_gpu = weight_cpu[start:end].to(device=device, dtype=torch.float16).contiguous()
            rc = _OURO_DLL.ouro_quantize_w5g64_f16(
                ctypes.c_void_p(w_gpu.data_ptr()),
                ctypes.c_void_p(q_lo4[start:end].data_ptr()),
                ctypes.c_void_p(q_hi1[start:end].data_ptr()),
                ctypes.c_void_p(scale_zero[start:end].data_ptr()),
                rows,
                in_features,
                stream,
            )
            del w_gpu
            if rc != 0:
                raise RuntimeError(f"ouro_quantize_w5g64_f16 failed (cuda error {rc})")
        self.register_buffer("qweight", q_lo4, persistent=False)
        self.register_buffer("qhi1", q_hi1, persistent=False)
        self.register_buffer("scale_zero", scale_zero, persistent=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        if x.dim() == 3 and x.shape[0] == 1 and x.shape[1] == 1:
            x_c = x.contiguous()
            out = torch.empty((1, 1, self.out_features), device=x.device, dtype=torch.float16)
            stream = ctypes.c_void_p(torch.cuda.current_stream(x.device).cuda_stream)
            rc = _OURO_DLL.ouro_w5g64_gemv_f16(
                ctypes.c_void_p(self.qweight.data_ptr()),
                ctypes.c_void_p(self.qhi1.data_ptr()),
                ctypes.c_void_p(self.scale_zero.data_ptr()),
                ctypes.c_void_p(x_c.data_ptr()),
                ctypes.c_void_p(out.data_ptr()),
                self.out_features,
                self.in_features,
                stream,
            )
            if rc != 0:
                raise RuntimeError(f"ouro_w5g64_gemv_f16 failed (cuda error {rc})")
            return out
        needed = self.out_features * self.in_features
        buf = OuroW4G64Linear._prefill_scratch
        if buf is None or buf.device != x.device or buf.numel() < needed:
            buf = torch.empty(needed, device=x.device, dtype=torch.float16)
            OuroW4G64Linear._prefill_scratch = buf
        w_deq = buf[:needed].view(self.out_features, self.in_features)
        stream = ctypes.c_void_p(torch.cuda.current_stream(x.device).cuda_stream)
        rc = _OURO_DLL.ouro_dequant_w5g64_f16(
            ctypes.c_void_p(self.qweight.data_ptr()),
            ctypes.c_void_p(self.qhi1.data_ptr()),
            ctypes.c_void_p(self.scale_zero.data_ptr()),
            ctypes.c_void_p(w_deq.data_ptr()),
            self.out_features,
            self.in_features,
            stream,
        )
        if rc != 0:
            raise RuntimeError(f"ouro_dequant_w5g64_f16 failed (cuda error {rc})")
        return F.linear(x, w_deq)


class OuroFastFP16Linear(nn.Module):
    """Unquantized FP16 linear using CUDA GEMV, GPU-streamed TC prefill, and 4-row AVX2+F16C CPU GEMV."""

    _gpu_prefill_w: Optional[torch.Tensor] = None

    def __init__(self, weight_cpu: torch.Tensor, device: torch.device):
        super().__init__()
        self.out_features, self.in_features = weight_cpu.shape
        self.weight_mode = 0
        self.weight = nn.Parameter(weight_cpu.to(device=device, dtype=torch.float16).contiguous(), requires_grad=False)

    @classmethod
    def release_scratch(cls) -> None:
        cls._gpu_prefill_w = None

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        if x.dim() == 3 and x.shape[0] == 1 and x.shape[1] == 1 and _OURO_DLL is not None:
            x_c = x.contiguous()
            out = torch.empty((1, 1, self.out_features), device=x.device, dtype=torch.float16)
            if x.device.type == "cuda" and (self.in_features & 7) == 0:
                stream = ctypes.c_void_p(torch.cuda.current_stream(x.device).cuda_stream)
                rc = _OURO_DLL.ouro_fp16_gemv(
                    ctypes.c_void_p(self.weight.data_ptr()),
                    ctypes.c_void_p(x_c.data_ptr()),
                    ctypes.c_void_p(out.data_ptr()),
                    self.out_features,
                    self.in_features,
                    0,
                    stream,
                )
                if rc == 0:
                    return out
            elif x.device.type == "cpu" and (self.in_features & 15) == 0:
                rc = _OURO_DLL.ouro_cpu_fp16_gemv(
                    ctypes.c_void_p(self.weight.data_ptr()),
                    ctypes.c_void_p(x_c.data_ptr()),
                    ctypes.c_void_p(out.data_ptr()),
                    self.out_features,
                    self.in_features,
                )
                if rc == 0:
                    return out
        # Windows PyTorch CPU float16 F.linear has no AVX2 GEMM (~20-40x slower than Turing TC or FP32 MKL).
        # For CPU-offloaded layers during prefill (q_len >= 4), stream weight into a single reusable GPU
        # scratch buffer and run Turing FP16 Tensor Core GEMM, or fall back to FP32 MKL BLAS in pure CPU mode.
        if x.device.type == "cpu" and x.dtype == torch.float16 and x.numel() >= 4 * self.in_features:
            if torch.cuda.is_available() and os.environ.get("DORY_OURO_DEVICE", "auto").lower() != "cpu":
                needed = self.out_features * self.in_features
                need_mib = (needed * 2) / 1048576.0
                avail = available_vram_mib(0)
                if avail is None or avail > (need_mib + 256.0):
                    try:
                        dev = torch.device("cuda:0")
                        buf = OuroFastFP16Linear._gpu_prefill_w
                        if buf is None or buf.numel() < needed:
                            buf = torch.empty(needed, device=dev, dtype=torch.float16)
                            OuroFastFP16Linear._gpu_prefill_w = buf
                        w_gpu = buf[:needed].view(self.out_features, self.in_features)
                        w_gpu.copy_(self.weight, non_blocking=False)
                        x_gpu = x.to(device=dev, dtype=torch.float16)
                        out_gpu = F.linear(x_gpu, w_gpu)
                        return out_gpu.to(device="cpu", dtype=torch.float16)
                    except torch.cuda.OutOfMemoryError:
                        OuroFastFP16Linear._gpu_prefill_w = None
                        torch.cuda.empty_cache()
            # Pure CPU fallback: FP32 MKL/oneDNN BLAS is ~10x faster than scalar CPU FP16!
            w_f32 = self.weight.float()
            out_f32 = F.linear(x.float(), w_f32)
            del w_f32
            return out_f32.to(dtype=x.dtype)
        return F.linear(x, self.weight)


def make_linear(
    weight: torch.Tensor,
    device: torch.device,
    compute_dtype: torch.dtype,
    quant_mode: str,
) -> nn.Module:
    out_features, in_features = weight.shape
    if quant_mode == "q5" and device.type == "cuda":
        if _OURO_DLL is not None and compute_dtype == torch.float16 and (in_features & 63) == 0:
            return OuroW5G64Linear(weight, device)
    if quant_mode == "nf4" and device.type == "cuda":
        if _OURO_DLL is not None and compute_dtype == torch.float16 and (in_features & 63) == 0:
            return OuroW4G64Linear(weight, device)
        if bnb is not None:
            layer = bnb.nn.Linear4bit(
                in_features,
                out_features,
                bias=False,
                compute_dtype=compute_dtype,
                quant_type="nf4",
                compress_statistics=True,
            )
            layer.weight = bnb.nn.Params4bit(
                weight.to(dtype=compute_dtype).contiguous(),
                requires_grad=False,
                quant_type="nf4",
                compress_statistics=True,
            )
            return layer.to(device)
    if _OURO_DLL is not None and compute_dtype == torch.float16 and (
        (device.type == "cuda" and (in_features & 7) == 0)
        or (device.type == "cpu" and (in_features & 15) == 0)
    ):
        return OuroFastFP16Linear(weight, device)
    layer = nn.Linear(in_features, out_features, bias=False)
    layer.weight = nn.Parameter(weight.to(device=device, dtype=compute_dtype).contiguous(), requires_grad=False)
    return layer


class OuroAttention(nn.Module):
    def __init__(
        self,
        num_heads: int,
        num_kv_heads: int,
        head_dim: int,
        qkv_proj: nn.Module,
        o_proj: nn.Module,
    ):
        super().__init__()
        self.num_heads = num_heads
        self.num_kv_heads = num_kv_heads
        self.head_dim = head_dim
        self.q_dim = num_heads * head_dim
        self.kv_dim = num_kv_heads * head_dim
        self.num_kv_groups = num_heads // num_kv_heads
        self.scaling = head_dim ** -0.5
        self.qkv_proj = qkv_proj
        self.o_proj = o_proj

    def forward(
        self,
        hidden_states: torch.Tensor,
        cos: torch.Tensor,
        sin: torch.Tensor,
        kv_cache: OuroKVCache,
        slot: int,
        attn_mask: Optional[torch.Tensor],
        is_causal: bool,
    ) -> torch.Tensor:
        bsz, q_len, _ = hidden_states.shape
        qkv = self.qkv_proj(hidden_states)
        q, k, v = qkv.split((self.q_dim, self.kv_dim, self.kv_dim), dim=-1)
        q = q.view(bsz, q_len, self.num_heads, self.head_dim).transpose(1, 2)
        k = k.view(bsz, q_len, self.num_kv_heads, self.head_dim).transpose(1, 2)
        v = v.view(bsz, q_len, self.num_kv_heads, self.head_dim).transpose(1, 2)
        q, k = apply_rotary_pos_emb(q, k, cos, sin)
        k, v = kv_cache.update(k, v, slot)
        k = repeat_kv(k, self.num_kv_groups)
        v = repeat_kv(v, self.num_kv_groups)
        out = F.scaled_dot_product_attention(
            q,
            k,
            v,
            attn_mask=attn_mask,
            dropout_p=0.0,
            is_causal=is_causal,
            scale=self.scaling,
        )
        out = out.transpose(1, 2).contiguous().view(bsz, q_len, self.q_dim)
        return self.o_proj(out)


class OuroMLP(nn.Module):
    def __init__(self, gate_up_proj: nn.Module, down_proj: nn.Module, intermediate_size: int):
        super().__init__()
        self.gate_up_proj = gate_up_proj
        self.down_proj = down_proj
        self.intermediate_size = intermediate_size

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        gate, up = self.gate_up_proj(x).split(self.intermediate_size, dim=-1)
        return self.down_proj(F.silu(gate) * up)


class OuroDecoderLayer(nn.Module):
    def __init__(
        self,
        self_attn: OuroAttention,
        mlp: OuroMLP,
        input_layernorm: OuroRMSNorm,
        input_layernorm_2: OuroRMSNorm,
        post_attention_layernorm: OuroRMSNorm,
        post_attention_layernorm_2: OuroRMSNorm,
        layer_device: torch.device,
        layer_dtype: torch.dtype,
    ):
        super().__init__()
        self.self_attn = self_attn
        self.mlp = mlp
        self.input_layernorm = input_layernorm
        self.input_layernorm_2 = input_layernorm_2
        self.post_attention_layernorm = post_attention_layernorm
        self.post_attention_layernorm_2 = post_attention_layernorm_2
        self.layer_device = layer_device
        self.layer_dtype = layer_dtype

    def forward(
        self,
        hidden_states: torch.Tensor,
        cos: torch.Tensor,
        sin: torch.Tensor,
        kv_cache: OuroKVCache,
        slot: int,
        attn_mask: Optional[torch.Tensor],
        is_causal: bool,
    ) -> torch.Tensor:
        residual = hidden_states
        h = self.input_layernorm(hidden_states)
        h = self.self_attn(h, cos, sin, kv_cache, slot, attn_mask, is_causal)
        h = self.input_layernorm_2(h)
        hidden_states = residual + h

        residual = hidden_states
        h = self.post_attention_layernorm(hidden_states)
        h = self.mlp(h)
        h = self.post_attention_layernorm_2(h)
        return residual + h


def _ouro_cache_path(model_dir: Path, weight_files: list[Path], quant_mode: str, gpu_layers: int) -> Optional[Path]:
    if os.environ.get("DORY_OURO_CACHE", "1") == "0":
        return None
    if quant_mode not in ("nf4", "q5") or _OURO_DLL is None or gpu_layers <= 0:
        return None
    cache_root = Path(os.environ.get("DORY_OURO_CACHE_DIR") or (Path.home() / ".dory-gui-ai-framework" / "ouro-cache"))
    sig_parts = [f"{wf.name}:{wf.stat().st_size}:{int(wf.stat().st_mtime)}" for wf in weight_files]
    sig = hashlib.sha256(f"{model_dir.name}|{quant_mode}|v8|{'|'.join(sig_parts)}".encode("utf-8")).hexdigest()[:16]
    slug = re.sub(r"[^A-Za-z0-9._-]+", "_", model_dir.name)
    return cache_root / f"{slug}_{quant_mode}_v8_{sig}.pt"


class OuroCausalLM(nn.Module):
    def __init__(
        self,
        cfg: dict[str, Any],
        weight_files: list[Path],
        gpu_layers: int,
        embed_on_gpu: bool,
        out_on_gpu: bool,
        gpu_dtype: torch.dtype,
        cpu_dtype: torch.dtype,
        gpu_quant_mode: str,
        total_ut_steps: int,
        early_exit_threshold: float,
        model_dir: Optional[Path] = None,
    ):
        super().__init__()
        self.cfg = cfg
        self.gpu_layers = int(gpu_layers)
        self.num_layers = int(cfg["num_hidden_layers"])
        self.cpu_layers = self.num_layers - self.gpu_layers
        self.cuda_dev = torch.device("cuda:0") if self.gpu_layers > 0 or embed_on_gpu or out_on_gpu else None
        self.cpu_dev = torch.device("cpu")
        self.gpu_dtype = gpu_dtype
        self.cpu_dtype = cpu_dtype
        self.gpu_quant_mode = gpu_quant_mode
        self.embed_device = self.cuda_dev if (embed_on_gpu and self.cuda_dev is not None) else self.cpu_dev
        self.embed_dtype = gpu_dtype if self.embed_device.type == "cuda" else cpu_dtype
        self.out_device = self.cuda_dev if (out_on_gpu and self.cuda_dev is not None) else self.cpu_dev
        self.out_dtype = gpu_dtype if self.out_device.type == "cuda" else cpu_dtype

        self.hidden_size = int(cfg["hidden_size"])
        self.intermediate_size = int(cfg["intermediate_size"])
        self.num_heads = int(cfg["num_attention_heads"])
        self.num_kv_heads = int(cfg.get("num_key_value_heads", self.num_heads))
        self.head_dim = int(cfg.get("head_dim", self.hidden_size // self.num_heads))
        self.vocab_size = int(cfg["vocab_size"])
        self.rms_norm_eps = float(cfg.get("rms_norm_eps", 1e-6))
        self.rope_theta = float(cfg.get("rope_theta", 1000000.0))
        self.total_ut_steps = int(total_ut_steps)
        self.early_exit_threshold = float(early_exit_threshold)

        inv_freq = 1.0 / (
            self.rope_theta ** (torch.arange(0, self.head_dim, 2, dtype=torch.int64).float() / self.head_dim)
        )
        self.inv_freq_cpu = inv_freq
        self.cos_gpu: Optional[torch.Tensor] = None
        self.sin_gpu: Optional[torch.Tensor] = None
        self.cos_cpu: Optional[torch.Tensor] = None
        self.sin_cpu: Optional[torch.Tensor] = None
        self._cuda_scratch: Optional[dict[str, torch.Tensor]] = None
        self._desc_cache_key: Optional[tuple[Any, ...]] = None
        self._desc_cache: list[Any] = []
        self._cuda_graphs: dict[tuple[Any, ...], Any] = {}
        self._cuda_graph_disabled: bool = False
        self._build_rope_caches(min(int(cfg.get("max_position_embeddings", 65536)), 8192))

        cache_file = (
            _ouro_cache_path(model_dir, weight_files, self.gpu_quant_mode, self.gpu_layers)
            if (model_dir is not None and self.gpu_dtype == torch.float16)
            else None
        )
        cached_packed: Optional[dict[str, Any]] = None
        if cache_file is not None and cache_file.is_file():
            try:
                cand = torch.load(str(cache_file), map_location="cpu", weights_only=True)
                if isinstance(cand, dict) and cand.get("version") == 8 and cand.get("quant") == self.gpu_quant_mode and cand.get("num_layers") == self.num_layers:
                    cached_packed = cand
                    log(f"Loaded pre-packed {self.gpu_quant_mode} v8 cache: {cache_file.name}")
            except Exception as exc:
                log(f"Ignoring invalid packed cache ({exc}); repacking from safetensors.")
                cached_packed = None

        key_to_shard: dict[str, Path] = {}
        for wf in weight_files:
            with safe_open(str(wf), framework="pt", device="cpu") as f:
                for k in f.keys():
                    key_to_shard[k] = wf

        open_handles: dict[Path, Any] = {}
        to_save_layers: list[dict[str, Any]] = []
        should_save_cache = (
            cache_file is not None
            and cached_packed is None
            and self.gpu_layers == self.num_layers
            and self.gpu_quant_mode in ("nf4", "q5")
            and self.gpu_dtype == torch.float16
        )
        try:
            for wf in weight_files:
                open_handles[wf] = safe_open(str(wf), framework="pt", device="cpu")

            def get_tensor(name: str) -> torch.Tensor:
                wf = key_to_shard[name]
                return open_handles[wf].get_tensor(name)

            def make_norm(name: str, dev: torch.device, dt: torch.dtype) -> OuroRMSNorm:
                norm = OuroRMSNorm(self.hidden_size, eps=self.rms_norm_eps)
                norm.weight = nn.Parameter(
                    get_tensor(name).to(device=dev, dtype=dt).contiguous(), requires_grad=False
                )
                return norm

            def _make_from_cache(entry: dict[str, Any], dev: torch.device) -> nn.Module:
                if self.gpu_quant_mode == "q5":
                    return OuroW5G64Linear(None, dev, packed=(entry["qw"], entry["qh"], entry["sz"], int(entry["out"]), int(entry["in"])))
                return OuroW4G64Linear(None, dev, packed=(entry["qw"], entry["sz"], int(entry["out"]), int(entry["in"])))

            def _pack_for_cache(mod: nn.Module) -> dict[str, Any]:
                if isinstance(mod, OuroW5G64Linear):
                    return {"qw": mod.qweight.detach().cpu(), "qh": mod.qhi1.detach().cpu(), "sz": mod.scale_zero.detach().cpu(), "out": mod.out_features, "in": mod.in_features}
                assert isinstance(mod, OuroW4G64Linear)
                return {"qw": mod.qweight.detach().cpu(), "sz": mod.scale_zero.detach().cpu(), "out": mod.out_features, "in": mod.in_features}

            emb_w = get_tensor("model.embed_tokens.weight").to(device=self.embed_device, dtype=self.embed_dtype).contiguous()
            self.embed_tokens = nn.Embedding(self.vocab_size, self.hidden_size)
            self.embed_tokens.weight = nn.Parameter(emb_w, requires_grad=False)

            layers: list[OuroDecoderLayer] = []
            cached_layers = cached_packed.get("layers") if isinstance(cached_packed, dict) else None
            for i in range(self.num_layers):
                prefix = f"model.layers.{i}"
                on_gpu = (i < self.gpu_layers) and (self.cuda_dev is not None)
                ldev = self.cuda_dev if on_gpu else self.cpu_dev
                ldt = self.gpu_dtype if on_gpu else self.cpu_dtype
                qmode_here = self.gpu_quant_mode if on_gpu else "fp16"

                if on_gpu and isinstance(cached_layers, list) and i < len(cached_layers) and qmode_here in ("nf4", "q5"):
                    cl = cached_layers[i]
                    qkv_proj = _make_from_cache(cl["qkv"], ldev)
                    o_proj = _make_from_cache(cl["o"], ldev)
                    gu_proj = _make_from_cache(cl["gu"], ldev)
                    dn_proj = _make_from_cache(cl["dn"], ldev)
                else:
                    qkv_w = torch.cat(
                        [
                            get_tensor(f"{prefix}.self_attn.q_proj.weight"),
                            get_tensor(f"{prefix}.self_attn.k_proj.weight"),
                            get_tensor(f"{prefix}.self_attn.v_proj.weight"),
                        ],
                        dim=0,
                    )
                    qkv_proj = make_linear(qkv_w, ldev, ldt, qmode_here)
                    del qkv_w
                    o_proj = make_linear(get_tensor(f"{prefix}.self_attn.o_proj.weight"), ldev, ldt, qmode_here)

                    gate_up_w = torch.cat(
                        [
                            get_tensor(f"{prefix}.mlp.gate_proj.weight"),
                            get_tensor(f"{prefix}.mlp.up_proj.weight"),
                        ],
                        dim=0,
                    )
                    gu_proj = make_linear(gate_up_w, ldev, ldt, qmode_here)
                    del gate_up_w
                    dn_proj = make_linear(get_tensor(f"{prefix}.mlp.down_proj.weight"), ldev, ldt, qmode_here)
                    if should_save_cache and isinstance(qkv_proj, (OuroW4G64Linear, OuroW5G64Linear)):
                        to_save_layers.append({
                            "qkv": _pack_for_cache(qkv_proj),
                            "o": _pack_for_cache(o_proj),
                            "gu": _pack_for_cache(gu_proj),
                            "dn": _pack_for_cache(dn_proj),
                        })

                attn = OuroAttention(
                    num_heads=self.num_heads,
                    num_kv_heads=self.num_kv_heads,
                    head_dim=self.head_dim,
                    qkv_proj=qkv_proj,
                    o_proj=o_proj,
                )
                mlp = OuroMLP(
                    gate_up_proj=gu_proj,
                    down_proj=dn_proj,
                    intermediate_size=self.intermediate_size,
                )

                layers.append(
                    OuroDecoderLayer(
                        self_attn=attn,
                        mlp=mlp,
                        input_layernorm=make_norm(f"{prefix}.input_layernorm.weight", ldev, ldt),
                        input_layernorm_2=make_norm(f"{prefix}.input_layernorm_2.weight", ldev, ldt),
                        post_attention_layernorm=make_norm(f"{prefix}.post_attention_layernorm.weight", ldev, ldt),
                        post_attention_layernorm_2=make_norm(f"{prefix}.post_attention_layernorm_2.weight", ldev, ldt),
                        layer_device=ldev,
                        layer_dtype=ldt,
                    )
                )
            self.layers = nn.ModuleList(layers)
            self.norm = make_norm("model.norm.weight", self.out_device, self.out_dtype)

            self.early_exit_gate: Optional[nn.Linear] = None
            if "model.early_exit_gate.weight" in key_to_shard:
                gate = nn.Linear(self.hidden_size, 1, bias="model.early_exit_gate.bias" in key_to_shard)
                gate.weight = nn.Parameter(
                    get_tensor("model.early_exit_gate.weight").to(device=self.out_device, dtype=self.out_dtype).contiguous(),
                    requires_grad=False,
                )
                if "model.early_exit_gate.bias" in key_to_shard:
                    gate.bias = nn.Parameter(
                        get_tensor("model.early_exit_gate.bias").to(device=self.out_device, dtype=self.out_dtype).contiguous(),
                        requires_grad=False,
                    )
                self.early_exit_gate = gate

            use_w5_lm_head = (
                self.out_device.type == "cuda"
                and self.out_dtype == torch.float16
                and self.gpu_quant_mode in ("nf4", "q5")
                and _OURO_DLL is not None
                and _OURO_DLL_VERSION >= 7508
                and not cfg.get("tie_word_embeddings", False)
                and "lm_head.weight" in key_to_shard
            )
            cached_lm = cached_packed.get("lm_head") if isinstance(cached_packed, dict) else None
            if use_w5_lm_head:
                if isinstance(cached_lm, dict) and "qh" in cached_lm:
                    self.lm_head = OuroW5G64Linear(
                        None, self.out_device,
                        packed=(cached_lm["qw"], cached_lm["qh"], cached_lm["sz"], int(cached_lm["out"]), int(cached_lm["in"])),
                    )
                else:
                    self.lm_head = OuroW5G64Linear(get_tensor("lm_head.weight"), self.out_device)
            elif cfg.get("tie_word_embeddings", False) or "lm_head.weight" not in key_to_shard:
                self.lm_head = nn.Linear(self.hidden_size, self.vocab_size, bias=False)
                if self.out_device == self.embed_device and self.out_dtype == self.embed_dtype:
                    self.lm_head.weight = self.embed_tokens.weight
                else:
                    self.lm_head.weight = nn.Parameter(
                        self.embed_tokens.weight.to(device=self.out_device, dtype=self.out_dtype).contiguous(),
                        requires_grad=False,
                    )
            else:
                self.lm_head = nn.Linear(self.hidden_size, self.vocab_size, bias=False)
                self.lm_head.weight = nn.Parameter(
                    get_tensor("lm_head.weight").to(device=self.out_device, dtype=self.out_dtype).contiguous(),
                    requires_grad=False,
                )

            if should_save_cache and cache_file is not None and len(to_save_layers) == self.num_layers:
                try:
                    cache_file.parent.mkdir(parents=True, exist_ok=True)
                    tmp_cache = cache_file.with_suffix(f".tmp-{os.getpid()}")
                    payload: dict[str, Any] = {
                        "version": 8,
                        "quant": self.gpu_quant_mode,
                        "num_layers": self.num_layers,
                        "layers": to_save_layers,
                    }
                    if isinstance(self.lm_head, OuroW5G64Linear):
                        payload["lm_head"] = _pack_for_cache(self.lm_head)
                    torch.save(payload, str(tmp_cache))
                    os.replace(str(tmp_cache), str(cache_file))
                    log(f"Saved pre-packed {self.gpu_quant_mode} v8 cache for fast reloads: {cache_file.name}")
                except Exception as exc:
                    log(f"Could not write packed cache (non-fatal): {exc}")
            to_save_layers.clear()
        finally:
            open_handles.clear()
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()

    def _build_rope_caches(self, max_len: int) -> None:
        pos = torch.arange(0, max_len, dtype=torch.float32)
        freqs = torch.outer(pos, self.inv_freq_cpu)
        emb = torch.cat((freqs, freqs), dim=-1).unsqueeze(0)
        cos_f = emb.cos()
        sin_f = emb.sin()
        if self.gpu_layers > 0 and self.cuda_dev is not None:
            self.cos_gpu = cos_f.to(device=self.cuda_dev, dtype=self.gpu_dtype)
            self.sin_gpu = sin_f.to(device=self.cuda_dev, dtype=self.gpu_dtype)
        if self.cpu_layers > 0:
            self.cos_cpu = cos_f.to(device=self.cpu_dev, dtype=self.cpu_dtype)
            self.sin_cpu = sin_f.to(device=self.cpu_dev, dtype=self.cpu_dtype)
        self._cuda_graphs.clear()

    def _rope(self, start_pos: int, q_len: int) -> tuple[Optional[torch.Tensor], Optional[torch.Tensor], Optional[torch.Tensor], Optional[torch.Tensor]]:
        end_pos = start_pos + q_len
        cur_cap = (
            self.cos_gpu.shape[1]
            if self.cos_gpu is not None
            else (self.cos_cpu.shape[1] if self.cos_cpu is not None else 0)
        )
        if end_pos > cur_cap:
            self._build_rope_caches(max(end_pos, cur_cap * 2 if cur_cap else 4096))
        cg = self.cos_gpu[:, start_pos:end_pos, :] if self.cos_gpu is not None else None
        sg = self.sin_gpu[:, start_pos:end_pos, :] if self.sin_gpu is not None else None
        cc = self.cos_cpu[:, start_pos:end_pos, :] if self.cos_cpu is not None else None
        sc = self.sin_cpu[:, start_pos:end_pos, :] if self.sin_cpu is not None else None
        return cg, sg, cc, sc

    def _init_cuda_scratch(self) -> dict[str, torch.Tensor]:
        if self._cuda_scratch is None:
            dev = self.cuda_dev
            assert dev is not None
            q_dim = self.num_heads * self.head_dim
            kv_dim = self.num_kv_heads * self.head_dim
            self._cuda_scratch = {
                "h_work": torch.empty(self.hidden_size, device=dev, dtype=torch.float16),
                "h": torch.empty(self.hidden_size, device=dev, dtype=torch.float16),
                "qkv": torch.empty(q_dim + 2 * kv_dim, device=dev, dtype=torch.float16),
                "attn": torch.empty(q_dim, device=dev, dtype=torch.float16),
                "gu": torch.empty(2 * self.intermediate_size, device=dev, dtype=torch.float16),
                "act": torch.empty(self.intermediate_size, device=dev, dtype=torch.float16),
                "pout": torch.empty(self.num_heads * 16 * self.head_dim, device=dev, dtype=torch.float32),
                "pm": torch.empty(self.num_heads * 16, device=dev, dtype=torch.float32),
                "pl": torch.empty(self.num_heads * 16, device=dev, dtype=torch.float32),
                "d_pos": torch.empty(1, device=dev, dtype=torch.int32),
                "d_tok": torch.empty(1, device=dev, dtype=torch.int32),
                "logits": torch.empty(self.vocab_size, device=dev, dtype=torch.float32),
            }
        return self._cuda_scratch

    def _can_use_cuda_decode(self, kv_cache: OuroKVCache) -> bool:
        if (
            _OURO_DLL is None
            or self.gpu_layers <= 0
            or self.cuda_dev is None
            or self.gpu_dtype != torch.float16
            or self.head_dim != 128
            or (self.hidden_size & 63) != 0
            or (self.intermediate_size & 63) != 0
            or kv_cache.kv_mode not in ("int8", "fp16")
        ):
            return False
        for i in range(self.gpu_layers):
            layer = self.layers[i]
            for proj in (layer.self_attn.qkv_proj, layer.self_attn.o_proj, layer.mlp.gate_up_proj, layer.mlp.down_proj):
                if not isinstance(proj, (OuroW4G64Linear, OuroW5G64Linear, OuroFastFP16Linear)):
                    return False
        return True

    def _get_gpu_descs(self, kv_cache: OuroKVCache, needed: int) -> Optional[list[Any]]:
        sig_items: list[Any] = [kv_cache.kv_mode]
        for ut in range(self.total_ut_steps):
            base = ut * self.num_layers
            for i in range(self.gpu_layers):
                slot = base + i
                dev = kv_cache.ensure_slot(needed, slot, self.cuda_dev, torch.float16)
                if dev.type != "cuda":
                    return None
                kb = kv_cache.k_buf[slot]
                sig_items.append((kb.data_ptr(), kb.shape[2]))
        key = tuple(sig_items)
        if self._desc_cache_key == key and len(self._desc_cache) == self.total_ut_steps:
            return self._desc_cache

        def _ptrs(proj: nn.Module) -> tuple[int, int, int, int]:
            if isinstance(proj, OuroW5G64Linear):
                return proj.qweight.data_ptr(), proj.scale_zero.data_ptr(), proj.qhi1.data_ptr(), 3
            if isinstance(proj, OuroW4G64Linear):
                return proj.qweight.data_ptr(), proj.scale_zero.data_ptr(), 0, 2
            return proj.weight.data_ptr(), 0, 0, 0

        kv_is_int8 = 1 if kv_cache.kv_mode == "int8" else 0
        descs: list[Any] = []
        for ut in range(self.total_ut_steps):
            base = ut * self.num_layers
            arr = (_OuroGpuLayerDesc * self.gpu_layers)()
            for i in range(self.gpu_layers):
                slot = base + i
                layer = self.layers[i]
                qkv_w, qkv_s, qkv_h, wmode = _ptrs(layer.self_attn.qkv_proj)
                o_w, o_s, o_h, _ = _ptrs(layer.self_attn.o_proj)
                gu_w, gu_s, gu_h, _ = _ptrs(layer.mlp.gate_up_proj)
                dn_w, dn_s, dn_h, _ = _ptrs(layer.mlp.down_proj)
                arr[i] = _OuroGpuLayerDesc(
                    qkv_w, qkv_s, qkv_h,
                    o_w, o_s, o_h,
                    gu_w, gu_s, gu_h,
                    dn_w, dn_s, dn_h,
                    layer.input_layernorm.weight.data_ptr(),
                    layer.input_layernorm_2.weight.data_ptr(),
                    layer.post_attention_layernorm.weight.data_ptr(),
                    layer.post_attention_layernorm_2.weight.data_ptr(),
                    kv_cache.k_buf[slot].data_ptr(),
                    kv_cache.v_buf[slot].data_ptr(),
                    kv_cache.k_scale[slot].data_ptr() if kv_is_int8 else 0,
                    kv_cache.v_scale[slot].data_ptr() if kv_is_int8 else 0,
                    int(kv_cache.k_buf[slot].shape[2]),
                    wmode,
                    kv_is_int8,
                    1,
                )
            descs.append(arr)
        self._desc_cache_key = key
        self._desc_cache = descs
        self._cuda_graphs.clear()
        return descs

    def _run_lm_head_cuda(self, fh_vec: torch.Tensor, logits_out: torch.Tensor, stream: ctypes.c_void_p) -> int:
        if isinstance(self.lm_head, OuroW5G64Linear):
            return int(_OURO_DLL.ouro_w5g64_gemv_f32(
                ctypes.c_void_p(self.lm_head.qweight.data_ptr()),
                ctypes.c_void_p(self.lm_head.qhi1.data_ptr()),
                ctypes.c_void_p(self.lm_head.scale_zero.data_ptr()),
                ctypes.c_void_p(fh_vec.data_ptr()),
                ctypes.c_void_p(logits_out.data_ptr()),
                self.vocab_size,
                self.hidden_size,
                stream,
            ))
        return int(_OURO_DLL.ouro_fp16_gemv(
            ctypes.c_void_p(self.lm_head.weight.data_ptr()),
            ctypes.c_void_p(fh_vec.data_ptr()),
            ctypes.c_void_p(logits_out.data_ptr()),
            self.vocab_size,
            self.hidden_size,
            1,
            stream,
        ))

    def _get_or_capture_cuda_graph(
        self,
        descs: list[Any],
        sc: dict[str, torch.Tensor],
        num_splits: int,
        compute_logits: bool,
    ) -> Optional[Any]:
        if (
            self._cuda_graph_disabled
            or _OURO_DLL_VERSION < 7508
            or os.environ.get("DORY_OURO_CUDA_GRAPH", "1") == "0"
            or self.cpu_layers > 0
            or self.out_device.type != "cuda"
            or self.out_dtype != torch.float16
            or self.cos_gpu is None
            or self.sin_gpu is None
        ):
            return None
        gkey = (self._desc_cache_key, self.cos_gpu.data_ptr(), num_splits, bool(compute_logits))
        existing = self._cuda_graphs.get(gkey)
        if existing is not None:
            return existing
        try:
            # Keep at most 3 live graphs (short/long/nologits) to bound WDDM driver memory.
            if len(self._cuda_graphs) >= 3:
                self._cuda_graphs.clear()
            cap_stream = torch.cuda.Stream(device=self.cuda_dev)
            cap_stream_ptr = ctypes.c_void_p(cap_stream.cuda_stream)
            # Warm up stream context without modifying any KV cache slot.
            with torch.cuda.stream(cap_stream):
                _OURO_DLL.ouro_rmsnorm_f16(
                    ctypes.c_void_p(sc["h_work"].data_ptr()),
                    ctypes.c_void_p(self.norm.weight.data_ptr()),
                    ctypes.c_void_p(sc["h"].data_ptr()),
                    self.hidden_size,
                    ctypes.c_float(self.rms_norm_eps),
                    cap_stream_ptr,
                )
            torch.cuda.synchronize(self.cuda_dev)

            g = torch.cuda.CUDAGraph()
            embed_gpu = (self.embed_device.type == "cuda" and self.embed_dtype == torch.float16)
            with torch.cuda.graph(g, stream=cap_stream):
                if embed_gpu:
                    rc = _OURO_DLL.ouro_embed_lookup_f16(
                        ctypes.c_void_p(self.embed_tokens.weight.data_ptr()),
                        ctypes.c_void_p(sc["d_tok"].data_ptr()),
                        ctypes.c_void_p(sc["h_work"].data_ptr()),
                        self.hidden_size,
                        cap_stream_ptr,
                    )
                    if rc != 0:
                        raise RuntimeError(f"ouro_embed_lookup_f16 capture failed ({rc})")
                for current_ut in range(self.total_ut_steps):
                    rc = _OURO_DLL.ouro_run_gpu_layers_decode(
                        ctypes.c_void_p(sc["h_work"].data_ptr()),
                        ctypes.byref(descs[current_ut]),
                        self.gpu_layers,
                        ctypes.c_void_p(self.cos_gpu.data_ptr()),
                        ctypes.c_void_p(self.sin_gpu.data_ptr()),
                        ctypes.c_void_p(sc["h"].data_ptr()),
                        ctypes.c_void_p(sc["qkv"].data_ptr()),
                        ctypes.c_void_p(sc["attn"].data_ptr()),
                        ctypes.c_void_p(sc["gu"].data_ptr()),
                        ctypes.c_void_p(sc["act"].data_ptr()),
                        ctypes.c_void_p(sc["pout"].data_ptr()),
                        ctypes.c_void_p(sc["pm"].data_ptr()),
                        ctypes.c_void_p(sc["pl"].data_ptr()),
                        self.hidden_size,
                        self.intermediate_size,
                        self.num_heads,
                        self.num_kv_heads,
                        self.head_dim,
                        ctypes.c_void_p(sc["d_pos"].data_ptr()),
                        num_splits,
                        ctypes.c_float(self.rms_norm_eps),
                        cap_stream_ptr,
                    )
                    if rc != 0:
                        raise RuntimeError(f"ouro_run_gpu_layers_decode capture failed ({rc})")
                    rc = _OURO_DLL.ouro_rmsnorm_f16(
                        ctypes.c_void_p(sc["h_work"].data_ptr()),
                        ctypes.c_void_p(self.norm.weight.data_ptr()),
                        ctypes.c_void_p(sc["h_work"].data_ptr()),
                        self.hidden_size,
                        ctypes.c_float(self.rms_norm_eps),
                        cap_stream_ptr,
                    )
                    if rc != 0:
                        raise RuntimeError(f"ouro_rmsnorm_f16 capture failed ({rc})")
                if compute_logits:
                    rc = self._run_lm_head_cuda(sc["h_work"], sc["logits"], cap_stream_ptr)
                    if rc != 0:
                        raise RuntimeError(f"lm_head capture failed ({rc})")
            torch.cuda.synchronize(self.cuda_dev)
            self._cuda_graphs[gkey] = g
            return g
        except Exception as exc:
            log(f"CUDA Graph capture disabled (falling back to eager C++ decode): {exc}")
            self._cuda_graph_disabled = True
            self._cuda_graphs.clear()
            return None

    @torch.no_grad()
    def forward_step(self, input_ids: list[int], kv_cache: OuroKVCache, compute_logits: bool = True) -> Optional[torch.Tensor]:
        q_len = len(input_ids)
        past_len = kv_cache.seq_len
        cos_g, sin_g, cos_c, sin_c = self._rope(past_len, q_len)

        use_early_exit = (
            compute_logits
            and self.early_exit_gate is not None
            and 0.0 < self.early_exit_threshold < 1.0
            and self.total_ut_steps > 1
        )

        # Ultra-fast single-token C++/CUDA decode path (full-model CUDA Graph when all layers+lm_head on GPU).
        if q_len == 1 and self._can_use_cuda_decode(kv_cache):
            descs = self._get_gpu_descs(kv_cache, past_len + 1)
            if descs is not None:
                sc = self._init_cuda_scratch()
                seq_len = past_len + 1
                if not use_early_exit and self.cpu_layers == 0 and self.out_device.type == "cuda" and self.out_dtype == torch.float16:
                    bucket_splits = 1 if seq_len <= 128 else 8
                    g = self._get_or_capture_cuda_graph(descs, sc, bucket_splits, compute_logits)
                    if g is not None:
                        sc["d_pos"].fill_(past_len)
                        if self.embed_device.type == "cuda" and self.embed_dtype == torch.float16:
                            sc["d_tok"].fill_(int(input_ids[0]))
                        else:
                            sc["h_work"].copy_(self.embed_tokens.weight[int(input_ids[0])].to(torch.float16), non_blocking=True)
                        g.replay()
                        kv_cache.advance(1)
                        if not compute_logits:
                            return None
                        return sc["logits"].unsqueeze(0)

                stream = ctypes.c_void_p(torch.cuda.current_stream(self.cuda_dev).cuda_stream)
                sc["d_pos"].fill_(past_len)
                num_splits = 1 if seq_len <= 128 else min(16, (seq_len + 63) // 64)
                ids_t = torch.tensor([input_ids], dtype=torch.long, device=self.embed_device)
                hidden = self.embed_tokens(ids_t)
                step_hiddens: list[torch.Tensor] = []
                step_gates: list[torch.Tensor] = []

                for current_ut in range(self.total_ut_steps):
                    base_slot = current_ut * self.num_layers
                    if hidden.device != self.cuda_dev or hidden.dtype != torch.float16:
                        hidden = hidden.to(device=self.cuda_dev, dtype=torch.float16)
                    h_vec = hidden.view(self.hidden_size).contiguous()
                    rc = _OURO_DLL.ouro_run_gpu_layers_decode(
                        ctypes.c_void_p(h_vec.data_ptr()),
                        ctypes.byref(descs[current_ut]),
                        self.gpu_layers,
                        ctypes.c_void_p(self.cos_gpu.data_ptr()),
                        ctypes.c_void_p(self.sin_gpu.data_ptr()),
                        ctypes.c_void_p(sc["h"].data_ptr()),
                        ctypes.c_void_p(sc["qkv"].data_ptr()),
                        ctypes.c_void_p(sc["attn"].data_ptr()),
                        ctypes.c_void_p(sc["gu"].data_ptr()),
                        ctypes.c_void_p(sc["act"].data_ptr()),
                        ctypes.c_void_p(sc["pout"].data_ptr()),
                        ctypes.c_void_p(sc["pm"].data_ptr()),
                        ctypes.c_void_p(sc["pl"].data_ptr()),
                        self.hidden_size,
                        self.intermediate_size,
                        self.num_heads,
                        self.num_kv_heads,
                        self.head_dim,
                        ctypes.c_void_p(sc["d_pos"].data_ptr()),
                        num_splits,
                        ctypes.c_float(self.rms_norm_eps),
                        stream,
                    )
                    if rc != 0:
                        raise RuntimeError(f"ouro_run_gpu_layers_decode failed (cuda error {rc})")
                    hidden = h_vec.view(1, 1, self.hidden_size)

                    if self.cpu_layers > 0:
                        hidden = hidden.to(device=self.cpu_dev, dtype=self.cpu_dtype)
                        for layer_idx in range(self.gpu_layers, self.num_layers):
                            hidden = self.layers[layer_idx](
                                hidden, cos_c, sin_c, kv_cache, base_slot + layer_idx, None, False
                            )

                    if self.out_device.type == "cuda" and self.out_dtype == torch.float16:
                        if hidden.device != self.out_device or hidden.dtype != torch.float16:
                            hidden = hidden.to(device=self.out_device, dtype=torch.float16)
                        h_norm_in = hidden.view(self.hidden_size).contiguous()
                        h_norm_out = torch.empty_like(h_norm_in)
                        rc = _OURO_DLL.ouro_rmsnorm_f16(
                            ctypes.c_void_p(h_norm_in.data_ptr()),
                            ctypes.c_void_p(self.norm.weight.data_ptr()),
                            ctypes.c_void_p(h_norm_out.data_ptr()),
                            self.hidden_size,
                            ctypes.c_float(self.rms_norm_eps),
                            stream,
                        )
                        if rc != 0:
                            raise RuntimeError(f"ouro_rmsnorm_f16 failed (cuda error {rc})")
                        hidden = h_norm_out.view(1, 1, self.hidden_size)
                    else:
                        if hidden.device != self.out_device or hidden.dtype != self.out_dtype:
                            hidden = hidden.to(device=self.out_device, dtype=self.out_dtype)
                        hidden = self.norm(hidden)

                    if use_early_exit:
                        step_hiddens.append(hidden)
                        step_gates.append(self.early_exit_gate(hidden))

                kv_cache.advance(1)
                if not compute_logits:
                    return None

                if use_early_exit and step_gates:
                    pdfs = []
                    remaining = torch.ones_like(step_gates[0].squeeze(-1).float())
                    for idx, g in enumerate(step_gates):
                        lam = torch.sigmoid(g.squeeze(-1).float())
                        if idx < len(step_gates) - 1:
                            p = lam * remaining
                            remaining = remaining * (1.0 - lam)
                        else:
                            p = remaining
                        pdfs.append(p)
                    cum = torch.cumsum(torch.stack(pdfs, dim=-1), dim=-1)
                    mask = cum >= self.early_exit_threshold
                    chosen = int(torch.argmax(mask.float(), dim=-1).item()) if bool(mask.any().item()) else len(step_hiddens) - 1
                    final_h = step_hiddens[chosen]
                else:
                    final_h = hidden

                if self.out_device.type == "cuda" and self.out_dtype == torch.float16:
                    fh_vec = final_h.view(self.hidden_size).contiguous()
                    rc = self._run_lm_head_cuda(fh_vec, sc["logits"], stream)
                    if rc != 0:
                        raise RuntimeError(f"lm_head CUDA GEMV failed (cuda error {rc})")
                    logits = sc["logits"].unsqueeze(0)
                elif self.out_device.type == "cpu" and self.out_dtype == torch.float16 and (self.hidden_size & 15) == 0:
                    fh_vec = final_h.view(self.hidden_size).contiguous()
                    out_h = torch.empty(self.vocab_size, dtype=torch.float16)
                    rc = _OURO_DLL.ouro_cpu_fp16_gemv(
                        ctypes.c_void_p(self.lm_head.weight.data_ptr()),
                        ctypes.c_void_p(fh_vec.data_ptr()),
                        ctypes.c_void_p(out_h.data_ptr()),
                        self.vocab_size,
                        self.hidden_size,
                    )
                    logits = out_h.unsqueeze(0) if rc == 0 else self.lm_head(final_h)[:, 0, :]
                else:
                    logits = self.lm_head(final_h)[:, 0, :]
                return logits

        attn_mask_gpu: Optional[torch.Tensor] = None
        attn_mask_cpu: Optional[torch.Tensor] = None
        is_causal = False
        if q_len > 1:
            if past_len == 0:
                is_causal = True
            else:
                total_k = past_len + q_len
                q_pos = torch.arange(past_len, total_k).unsqueeze(1)
                k_pos = torch.arange(total_k).unsqueeze(0)
                mask = (k_pos <= q_pos).unsqueeze(0).unsqueeze(0)
                if self.gpu_layers > 0 and self.cuda_dev is not None:
                    attn_mask_gpu = mask.to(self.cuda_dev)
                if self.cpu_layers > 0:
                    attn_mask_cpu = mask

        ids_t = torch.tensor([input_ids], dtype=torch.long, device=self.embed_device)
        hidden = self.embed_tokens(ids_t)
        step_hiddens = []
        step_gates = []

        for current_ut in range(self.total_ut_steps):
            base_slot = current_ut * self.num_layers
            for layer_idx, layer in enumerate(self.layers):
                if hidden.device != layer.layer_device or hidden.dtype != layer.layer_dtype:
                    hidden = hidden.to(device=layer.layer_device, dtype=layer.layer_dtype)
                if layer.layer_device.type == "cuda":
                    hidden = layer(hidden, cos_g, sin_g, kv_cache, base_slot + layer_idx, attn_mask_gpu, is_causal)
                else:
                    hidden = layer(hidden, cos_c, sin_c, kv_cache, base_slot + layer_idx, attn_mask_cpu, is_causal)
            if hidden.device != self.out_device or hidden.dtype != self.out_dtype:
                hidden = hidden.to(device=self.out_device, dtype=self.out_dtype)
            hidden = self.norm(hidden)
            if use_early_exit:
                last_h = hidden[:, -1:, :]
                step_hiddens.append(last_h)
                step_gates.append(self.early_exit_gate(last_h))

        kv_cache.advance(q_len)
        if q_len > 1:
            OuroW4G64Linear.release_scratch()
            OuroFastFP16Linear.release_scratch()
        if not compute_logits:
            return None

        if use_early_exit and step_gates:
            pdfs = []
            remaining = torch.ones_like(step_gates[0].squeeze(-1).float())
            for idx, g in enumerate(step_gates):
                lam = torch.sigmoid(g.squeeze(-1).float())
                if idx < len(step_gates) - 1:
                    p = lam * remaining
                    remaining = remaining * (1.0 - lam)
                else:
                    p = remaining
                pdfs.append(p)
            cum = torch.cumsum(torch.stack(pdfs, dim=-1), dim=-1)
            mask = cum >= self.early_exit_threshold
            chosen = int(torch.argmax(mask.float(), dim=-1).item()) if bool(mask.any().item()) else len(step_hiddens) - 1
            final_h = step_hiddens[chosen]
        else:
            final_h = hidden[:, -1:, :]

        logits = self.lm_head(final_h)[:, 0, :]
        if not torch.isfinite(logits).all().item():
            raise RuntimeError("Model produced non-finite logits (possible FP16 overflow).")
        return logits


@torch.no_grad()
def sample_next_token(
    logits: torch.Tensor,
    recent_ids: list[int],
    temperature: float,
    top_p: float,
    top_k: int,
    min_p: float,
    repeat_penalty: float,
) -> int:
    scores = logits[0].float()
    if repeat_penalty and abs(repeat_penalty - 1.0) > 1e-4 and recent_ids:
        scores = scores.clone()
        uniq = torch.tensor(list(set(recent_ids[-256:])), device=scores.device, dtype=torch.long)
        sel = scores.index_select(0, uniq)
        sel = torch.where(sel > 0, sel / repeat_penalty, sel * repeat_penalty)
        scores.scatter_(0, uniq, sel)

    if temperature is None or temperature <= 1e-5:
        top_val, top_idx = torch.max(scores, dim=-1)
        if not torch.isfinite(top_val).item():
            raise RuntimeError("Model produced non-finite logits (possible FP16 overflow).")
        return int(top_idx.item())

    # Fast single-sync top-k / top-p GPU sampling: sort only top-k (<=256) instead of 49,152!
    vocab_n = int(scores.shape[-1])
    k = int(top_k) if (top_k and 0 < top_k < vocab_n) else min(256, vocab_n)
    top_vals, top_idx = torch.topk(scores, k, sorted=True)
    scaled = top_vals / float(temperature)
    probs = torch.nan_to_num(torch.softmax(scaled, dim=-1), nan=0.0, posinf=0.0, neginf=0.0)
    if min_p and min_p > 0.0:
        thresh = float(min_p) * probs[0]
        probs = torch.where(probs < thresh, torch.zeros_like(probs), probs)
    if top_p and 0.0 < top_p < 1.0:
        cum = torch.cumsum(probs, dim=-1)
        remove = cum - probs > float(top_p)
        remove[0] = False
        probs = probs.masked_fill(remove, 0.0)
    total = probs.sum()
    probs = torch.where(total > 0, probs / total.clamp_min(1e-12), torch.zeros_like(probs))
    probs[0] = torch.where(total > 0, probs[0], torch.ones_like(probs[0]))
    choice = torch.multinomial(probs, 1)
    picked = top_idx.gather(0, choice)
    # Single 8-byte GPU->CPU sync for both picked token ID and finiteness check.
    pair = torch.stack([picked[0].to(torch.float32), top_vals[0]]).cpu()
    if not math.isfinite(float(pair[1].item())):
        raise RuntimeError("Model produced non-finite logits (possible FP16 overflow).")
    return int(pair[0].item())


class IncrementalDecoder:
    """O(1)-amortized UTF-8 incremental decoder (avoids O(N^2) full-sequence re-decode)."""

    def __init__(self, tokenizer: Any):
        self.tokenizer = tokenizer
        self.ids: list[int] = []
        self.emitted: str = ""

    def push(self, token_id: int) -> str:
        self.ids.append(token_id)
        full = self.tokenizer.decode(self.ids, skip_special_tokens=False, clean_up_tokenization_spaces=False)
        if full.endswith("\ufffd"):
            return ""
        delta = full[len(self.emitted) :]
        self.emitted = full
        if len(self.ids) >= 32:
            tail = self.ids[-4:]
            self.ids = tail
            self.emitted = self.tokenizer.decode(tail, skip_special_tokens=False, clean_up_tokenization_spaces=False)
        return delta

    def flush(self) -> str:
        if not self.ids:
            return ""
        full = self.tokenizer.decode(self.ids, skip_special_tokens=False, clean_up_tokenization_spaces=False)
        delta = full[len(self.emitted) :]
        self.emitted = full
        return delta

    def reset(self) -> None:
        self.ids = []
        self.emitted = ""


def _compact_tool_param(name: str, prop: dict[str, Any], required: set[str]) -> str:
    star = "*" if name in required else ""
    enum = prop.get("enum")
    if isinstance(enum, list) and enum:
        vals = "|".join(str(v) for v in enum[:12])
        return f"{name}{star}={vals}"
    t = prop.get("type")
    if isinstance(t, list):
        t = "/".join(str(x) for x in t)
    return f"{name}{star}:{t}" if t else f"{name}{star}"


def format_tools_system_block(tools: list[Any]) -> str:
    has_mcp = any(
        isinstance(item, dict) and isinstance(item.get("function"), dict) and item["function"].get("name") == "mcp_tools"
        for item in tools
    )
    lines = [
        "# Tools",
        "You have full autonomous access to the tools below (PC tools, Computer tools, and SG MCP via mcp_tools).",
        "To call a tool, output ONLY a <tool_call> block and STOP IMMEDIATELY. NEVER write or invent a tool response yourself.",
        "<tool_call>",
        '{"name": "tool_name", "arguments": {"param": "value"}}',
        "</tool_call>",
    ]
    if has_mcp:
        lines.extend([
            "For SG MCP requests (meds, status, web_search, budget, overlord, etc.), FIRST search to get the exact tool name, then call it:",
            "<tool_call>",
            '{"name": "mcp_tools", "arguments": {"action": "search", "query": "meds"}}',
            "</tool_call>",
        ])
    lines.append("Available tools:")
    for item in tools:
        fn = item.get("function") if isinstance(item, dict) else None
        if not isinstance(fn, dict) or not fn.get("name"):
            continue
        tname = str(fn["name"])
        desc = " ".join(str(fn.get("description") or "").split())[:96]
        params = fn.get("parameters") if isinstance(fn.get("parameters"), dict) else {}
        props = params.get("properties") if isinstance(params.get("properties"), dict) else {}
        req = set(params.get("required") or []) if isinstance(params.get("required"), list) else set()
        sig = ", ".join(_compact_tool_param(k, v if isinstance(v, dict) else {}, req) for k, v in list(props.items())[:14])
        lines.append(f"- {tname}({sig})" + (f": {desc}" if desc else ""))
    return "\n".join(lines)


def parse_tool_call_payload(raw: str) -> Optional[tuple[str, str]]:
    text = raw.strip()
    if not text:
        return None
    # Strip optional markdown code fences inside <tool_call>...</tool_call>.
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z0-9_-]*\s*|\s*```$", "", text).strip()
    # 1. JSON format: {"name": "...", "arguments": {...}} (also repair 1-2 missing trailing braces)
    candidates = [text]
    if text.startswith("{"):
        missing = text.count("{") - text.count("}")
        if 1 <= missing <= 3:
            candidates.append(text + ("}" * missing))
    for cand in candidates:
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict) and isinstance(obj.get("name"), str) and obj["name"].strip():
                if "arguments" in obj:
                    args = obj["arguments"]
                elif "parameters" in obj:
                    args = obj["parameters"]
                else:
                    args = {k: v for k, v in obj.items() if k != "name"}
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except Exception:
                        return obj["name"].strip(), args
                if args is None:
                    args = {}
                return obj["name"].strip(), json.dumps(args, ensure_ascii=False)
        except Exception:
            continue
    # 2. XML fallback: <function=NAME><parameter=K>V</parameter></function>
    m = re.match(r"^<function=([a-zA-Z0-9_.-]{1,128})>([\s\S]*?)</function>$", text)
    if m:
        fname, body = m.group(1), m.group(2).strip()
        args_dict: dict[str, Any] = {}
        for pm in re.finditer(r"<parameter=([\w-]{1,100})>([\s\S]*?)</parameter>", body):
            val = pm.group(2).strip("\r\n")
            try:
                args_dict[pm.group(1)] = json.loads(val)
            except Exception:
                args_dict[pm.group(1)] = val
        return fname, json.dumps(args_dict, ensure_ascii=False)
    return None


def _pending_tag_tail(text: str, tag: str = "<tool_call>") -> int:
    max_n = min(len(tag) - 1, len(text))
    for n in range(max_n, 0, -1):
        if tag.startswith(text[-n:]):
            return n
    return 0


class OuroRuntime:
    def __init__(
        self,
        model_dir: Path,
        alias: str,
        ctx_size: int,
        loops: int,
        quant: str,
        kv_mode: str,
        early_exit_threshold: float,
        gpu_layers: Optional[int] = None,
        vram_budget_mib: Optional[float] = None,
    ):
        self.model_dir = model_dir
        self.alias = alias
        self.ctx_size = int(ctx_size)
        self.loops = int(loops)
        self.quant = quant
        self.early_exit_threshold = float(early_exit_threshold)
        self.lock = threading.Lock()
        self.cached_ids: list[int] = []

        t0 = time.perf_counter()
        cfg, weight_files, ckpt_dtype = verify_ouro_dir(model_dir)
        max_pos = int(cfg.get("max_position_embeddings", 65536))
        if self.ctx_size > max_pos:
            self.ctx_size = max_pos

        self.tokenizer = AutoTokenizer.from_pretrained(str(model_dir), local_files_only=True)
        self.eos_ids = {int(cfg.get("eos_token_id", 2)), 0}
        if self.tokenizer.eos_token_id is not None:
            self.eos_ids.add(int(self.tokenizer.eos_token_id))
        self.think_start_id = self.tokenizer.convert_tokens_to_ids("<think>")
        self.think_end_id = self.tokenizer.convert_tokens_to_ids("</think>")
        if not isinstance(self.think_start_id, int) or self.think_start_id < 0:
            self.think_start_id = 3
        if not isinstance(self.think_end_id, int) or self.think_end_id < 0:
            self.think_end_id = 4

        force_cpu = os.environ.get("DORY_OURO_DEVICE", "auto").lower() == "cpu"
        native_bf16_hw = bool(torch.cuda.is_available() and torch.cuda.is_bf16_supported(including_emulation=False))

        if quant == "bf16":
            gpu_dtype = torch.bfloat16
            cpu_dtype = torch.bfloat16
        else:
            # RTX 2060 Turing (sm_75) lacks native hardware BF16 Tensor Cores; FP16 runs natively on GPU
            # (6.7x faster prefill) and 1.7x faster than BF16 on CPU while using half the RAM of FP32.
            gpu_dtype = torch.float16
            cpu_dtype = torch.float16

        if kv_mode == "fp16" and quant == "bf16":
            eff_kv_mode = "bf16"
        elif kv_mode in ("int8", "fp16", "bf16"):
            eff_kv_mode = kv_mode
        else:
            eff_kv_mode = "int8"
        self.kv_mode = eff_kv_mode

        split = plan_device_split(
            cfg=cfg,
            quant=quant,
            kv_mode=eff_kv_mode,
            loops=self.loops,
            ctx_size=self.ctx_size,
            requested_gpu_layers=gpu_layers,
            vram_budget_mib=vram_budget_mib,
            force_cpu=force_cpu,
        )

        actual_gpu_layers = split["gpu_layers"]
        actual_cpu_layers = split["cpu_layers"]
        total_layers = split["total_layers"]
        use_w5_gpu = split.get("use_w5_gpu", False) and actual_gpu_layers > 0
        use_nf4_gpu = split["use_nf4_gpu"] and actual_gpu_layers > 0
        gpu_quant_mode = "q5" if use_w5_gpu else ("nf4" if use_nf4_gpu else quant)

        if use_w5_gpu:
            if actual_cpu_layers > 0:
                weight_desc = f"W5G64 CUDA (5-bit GPU) + {dtype_label(cpu_dtype)} (CPU)"
            else:
                weight_desc = f"W5G64 CUDA (5-bit, {dtype_label(gpu_dtype)} compute)"
            weight_dtype_code = "q5"
            converted_from_bf16 = True
        elif use_nf4_gpu:
            qname = "W4G64 CUDA" if (_OURO_DLL is not None and gpu_dtype == torch.float16) else "NF4"
            if actual_cpu_layers > 0:
                weight_desc = f"{qname} (4-bit GPU) + {dtype_label(cpu_dtype)} (CPU)"
            else:
                weight_desc = f"{qname} (4-bit, {dtype_label(gpu_dtype)} compute)"
            weight_dtype_code = "nf4"
            converted_from_bf16 = True
        elif quant == "bf16":
            weight_dtype_code = "bf16"
            converted_from_bf16 = False
            if actual_gpu_layers > 0 and not native_bf16_hw:
                weight_desc = "BF16 (unquantized, emulated on RTX 2060 sm_75)"
            else:
                weight_desc = "BF16 (unquantized native)"
        else:
            weight_dtype_code = "fp16"
            converted_from_bf16 = "BF16" in ckpt_dtype
            cuda_tag = " CUDA" if (_OURO_DLL is not None and actual_gpu_layers > 0) else ""
            if converted_from_bf16:
                weight_desc = f"FP16 (unquantized{cuda_tag}, converted from BF16)"
            else:
                weight_desc = f"FP16 (unquantized{cuda_tag})"

        if eff_kv_mode == "int8":
            kv_desc = f"INT8 ({dtype_label(gpu_dtype)} scales)"
        else:
            kv_desc = eff_kv_mode.upper()

        if actual_gpu_layers == total_layers:
            device_summary = f"{total_layers}/{total_layers} layers GPU"
        elif actual_gpu_layers == 0:
            device_summary = f"0/{total_layers} GPU · CPU fallback"
        else:
            device_summary = f"{actual_gpu_layers}/{total_layers} GPU + {actual_cpu_layers} CPU"

        self.meta = {
            "n_ctx": self.ctx_size,
            "loops": self.loops,
            "checkpoint_dtype": ckpt_dtype,
            "weight_dtype": weight_dtype_code,
            "weight_label": weight_desc,
            "converted_from_bf16": converted_from_bf16,
            "native_bf16_hw": native_bf16_hw,
            "kv_dtype": eff_kv_mode,
            "kv_label": kv_desc,
            "gpu_layers": actual_gpu_layers,
            "cpu_layers": actual_cpu_layers,
            "total_layers": total_layers,
            "embed_on_gpu": split["embed_on_gpu"],
            "out_on_gpu": split["out_on_gpu"],
            "device_summary": device_summary,
            "strategy_label": f"Weights {weight_desc} · KV {kv_desc} · {device_summary}",
        }

        log(
            f"Loading {model_dir.name}: {self.meta['strategy_label']} "
            f"(K={self.loops}, ctx={self.ctx_size}, ckpt={ckpt_dtype})"
        )
        self.model = OuroCausalLM(
            cfg=cfg,
            weight_files=weight_files,
            gpu_layers=actual_gpu_layers,
            embed_on_gpu=split["embed_on_gpu"],
            out_on_gpu=split["out_on_gpu"],
            gpu_dtype=gpu_dtype,
            cpu_dtype=cpu_dtype,
            gpu_quant_mode=gpu_quant_mode,
            total_ut_steps=self.loops,
            early_exit_threshold=self.early_exit_threshold,
            model_dir=model_dir,
        )
        self.model.eval()
        rattle_ptx = _RattleOuroPTX.maybe_get()
        if rattle_ptx is not None:
            self.meta["rattle_ptx_sha256"] = rattle_ptx.sha256
        vram_cap = None
        if split["avail_vram_mib"] is not None:
            vram_cap = max(512.0, float(split["avail_vram_mib"]) - 650.0)
        self.kv_cache = OuroKVCache(
            num_slots=self.loops * self.model.num_layers,
            num_kv_heads=self.model.num_kv_heads,
            head_dim=self.model.head_dim,
            max_seq_len=self.ctx_size,
            kv_mode=self.kv_mode,
            vram_hard_cap_mib=vram_cap,
        )
        elapsed = time.perf_counter() - t0
        vram_mib = torch.cuda.memory_allocated(0) / 1048576.0 if torch.cuda.is_available() else 0.0
        self.meta["vram_allocated_mib"] = round(vram_mib, 1)
        log(f"Ready in {elapsed:.2f}s (VRAM allocated: {vram_mib:.1f} MiB, {device_summary})")

    def format_prompt(self, req: dict[str, Any]) -> tuple[list[int], bool]:
        raw_messages = req.get("messages")
        if not isinstance(raw_messages, list) or not raw_messages:
            raise ValueError("Request must contain a non-empty messages list.")

        tools = req.get("tools")
        tool_choice = req.get("tool_choice")
        tools_block = (
            format_tools_system_block(tools)
            if isinstance(tools, list) and len(tools) > 0 and tool_choice != "none"
            else ""
        )

        messages: list[dict[str, str]] = []
        for m in raw_messages:
            if not isinstance(m, dict):
                continue
            role = str(m.get("role") or "user")
            content = m.get("content")
            if isinstance(content, list):
                content = "\n".join(
                    str(part.get("text", "")) for part in content if isinstance(part, dict) and part.get("type") == "text"
                )
            elif content is None:
                content = ""
            else:
                content = str(content)

            if role == "assistant" and isinstance(m.get("tool_calls"), list) and m["tool_calls"]:
                call_blocks: list[str] = []
                for tc in m["tool_calls"]:
                    fn = tc.get("function") if isinstance(tc, dict) else None
                    if not isinstance(fn, dict) or not fn.get("name"):
                        continue
                    raw_args = fn.get("arguments", "{}")
                    if isinstance(raw_args, str):
                        try:
                            parsed_args = json.loads(raw_args)
                        except Exception:
                            parsed_args = raw_args
                    else:
                        parsed_args = raw_args
                    call_json = json.dumps({"name": str(fn["name"]), "arguments": parsed_args}, ensure_ascii=False)
                    call_blocks.append(f"<tool_call>\n{call_json}\n</tool_call>")
                joined_calls = "\n".join(call_blocks)
                content = (content.rstrip() + "\n" + joined_calls).strip() if content.strip() else joined_calls
            elif role == "tool":
                tname = str(m.get("name") or "tool")
                role = "user"
                content = f'<tool_response name="{tname}">\n{content}\n</tool_response>'
            elif role not in ("system", "user", "assistant"):
                role = "user"
                content = f"[Tool output]\n{content}"
            messages.append({"role": role, "content": content})

        if not messages:
            raise ValueError("No valid messages provided.")

        if tools_block:
            if messages[0]["role"] == "system":
                messages[0] = {"role": "system", "content": messages[0]["content"].rstrip() + "\n\n" + tools_block}
            else:
                messages.insert(0, {"role": "system", "content": "You are a helpful assistant.\n\n" + tools_block})

        kwargs = req.get("chat_template_kwargs") if isinstance(req.get("chat_template_kwargs"), dict) else {}
        enable_thinking = bool(kwargs.get("enable_thinking", False))
        add_gen_prompt = req.get("add_generation_prompt", True) is not False
        continue_final = bool(req.get("continue_final_message"))

        if continue_final and messages[-1]["role"] == "assistant":
            prompt_text = self.tokenizer.apply_chat_template(
                messages,
                tokenize=False,
                add_generation_prompt=False,
                enable_thinking=False,
            )
            suffix = "<|im_end|>\n"
            if prompt_text.endswith(suffix):
                prompt_text = prompt_text[: -len(suffix)]
            starts_in_think = False
        else:
            prompt_text = self.tokenizer.apply_chat_template(
                messages,
                tokenize=False,
                add_generation_prompt=add_gen_prompt,
                enable_thinking=enable_thinking,
            )
            starts_in_think = add_gen_prompt and enable_thinking
            if add_gen_prompt and not enable_thinking:
                prompt_text += "<think>\n\n</think>\n"

        input_ids = self.tokenizer.encode(prompt_text, add_special_tokens=False)
        return input_ids, starts_in_think

    def count_input_tokens(self, req: dict[str, Any]) -> int:
        input_ids, _ = self.format_prompt(req)
        return len(input_ids)

    def generate_events(self, req: dict[str, Any], on_event: Any) -> None:
        input_ids, starts_in_think = self.format_prompt(req)
        prompt_len = len(input_ids)
        if prompt_len >= self.ctx_size:
            raise OverflowError(
                f"the request ({prompt_len} tokens) exceeds the available context size ({self.ctx_size})"
            )

        cache_prompt = req.get("cache_prompt", True) is not False
        return_progress = bool(req.get("return_progress", False))
        temperature = float(req.get("temperature", 1.0))
        top_p = float(req.get("top_p", 0.7))
        top_k = int(req.get("top_k", 50))
        min_p = float(req.get("min_p", 0.0))
        repeat_penalty = float(req.get("repeat_penalty", 1.0))

        remaining_ctx = self.ctx_size - prompt_len
        req_max = req.get("max_tokens") or req.get("max_completion_tokens")
        max_new = min(int(req_max), remaining_ctx) if isinstance(req_max, int) and req_max > 0 else remaining_ctx

        budget_raw = req.get("reasoning_budget_tokens")
        reasoning_budget = int(budget_raw) if isinstance(budget_raw, int) and budget_raw > 0 else None
        budget_msg = str(req.get("reasoning_budget_message") or "\nI have thought about this enough.\n")

        stop_seqs = req.get("stop")
        if isinstance(stop_seqs, str):
            stop_seqs = [stop_seqs]
        elif not isinstance(stop_seqs, list):
            stop_seqs = []
        stop_seqs = [s for s in stop_seqs if isinstance(s, str) and s]

        chat_id = f"chatcmpl-{uuid.uuid4().hex[:16]}"
        created = int(time.time())

        def emit(payload: dict[str, Any]) -> None:
            on_event({"id": chat_id, "object": "chat.completion.chunk", "created": created, "model": self.alias, **payload})

        with self.lock:
            lcp = 0
            if cache_prompt and self.cached_ids and self.kv_cache.seq_len == len(self.cached_ids):
                limit = min(len(self.cached_ids), prompt_len - 1)
                while lcp < limit and self.cached_ids[lcp] == input_ids[lcp]:
                    lcp += 1
            if lcp == 0:
                self.kv_cache.clear()
                self.cached_ids = []
            else:
                self.kv_cache.truncate(lcp)
                self.cached_ids = self.cached_ids[:lcp]

            try:
                logits: Optional[torch.Tensor] = None
                pos = lcp
                while pos < prompt_len:
                    end = min(prompt_len, pos + PREFILL_CHUNK)
                    logits = self.model.forward_step(input_ids[pos:end], self.kv_cache, compute_logits=(end == prompt_len))
                    self.cached_ids.extend(input_ids[pos:end])
                    pos = end
                    if return_progress and pos < prompt_len:
                        emit({"choices": [], "prompt_progress": {"total": prompt_len, "processed": pos, "cache": lcp}})

                if return_progress:
                    emit({"choices": [], "prompt_progress": {"total": prompt_len, "processed": prompt_len, "cache": lcp}})

                tools_active = isinstance(req.get("tools"), list) and len(req["tools"]) > 0 and req.get("tool_choice") != "none"
                valid_tool_names: set[str] = set()
                if tools_active:
                    for item in req.get("tools") or []:
                        fn = item.get("function") if isinstance(item, dict) else None
                        if isinstance(fn, dict) and fn.get("name"):
                            valid_tool_names.add(str(fn["name"]))
                allow_parallel = req.get("parallel_tool_calls", True) is not False
                in_think = starts_in_think
                budget_triggered = False
                think_tokens = 0
                strip_post_think_nl = not starts_in_think
                reason_dec = IncrementalDecoder(self.tokenizer)
                content_dec = IncrementalDecoder(self.tokenizer)
                content_pending = ""
                in_tool_call = False
                tool_call_buf = ""
                emitted_tool_calls = 0
                generated_ids: list[int] = []
                recent_ids = list(input_ids[-256:])
                finish_reason = "length"
                t_gen_start = time.perf_counter()

                def emit_tool_call(tname: str, targs: str) -> bool:
                    nonlocal emitted_tool_calls, finish_reason
                    tc_idx = emitted_tool_calls
                    emitted_tool_calls += 1
                    emit(
                        {
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {
                                        "tool_calls": [
                                            {
                                                "index": tc_idx,
                                                "id": f"call_{uuid.uuid4().hex[:16]}",
                                                "type": "function",
                                                "function": {"name": tname, "arguments": targs},
                                            }
                                        ]
                                    },
                                    "finish_reason": None,
                                }
                            ]
                        }
                    )
                    finish_reason = "tool_calls"
                    return not allow_parallel

                def check_fenced_tool_call(full_text: str) -> bool:
                    # Catch small models emitting ```json {"name": "mcp_tools", ...} ``` without <tool_call> tags
                    # and stop BEFORE they hallucinate "Response from ...".
                    for m in re.finditer(r"```(?:json)?\s*([\s\S]*?)\s*```", full_text):
                        parsed = parse_tool_call_payload(m.group(1))
                        if parsed is not None and (not valid_tool_names or parsed[0] in valid_tool_names):
                            return emit_tool_call(parsed[0], parsed[1])
                    return False

                def _extract_balanced_json(text: str) -> Optional[str]:
                    start = text.find("{")
                    if start < 0:
                        return None
                    depth = 0
                    in_str = False
                    esc = False
                    for i in range(start, len(text)):
                        ch = text[i]
                        if in_str:
                            if esc:
                                esc = False
                            elif ch == "\\":
                                esc = True
                            elif ch == '"':
                                in_str = False
                        else:
                            if ch == '"':
                                in_str = True
                            elif ch == "{":
                                depth += 1
                            elif ch == "}":
                                depth -= 1
                                if depth == 0:
                                    return text[start : i + 1]
                    return None

                def handle_content_text(chunk: str) -> bool:
                    nonlocal content_pending, in_tool_call, tool_call_buf, finish_reason
                    if not chunk:
                        return False
                    if not tools_active:
                        emit({"choices": [{"index": 0, "delta": {"content": chunk}, "finish_reason": None}]})
                        return False
                    content_pending += chunk
                    while content_pending:
                        if not in_tool_call:
                            idx = content_pending.find("<tool_call>")
                            if idx >= 0:
                                before = content_pending[:idx]
                                if before:
                                    emit({"choices": [{"index": 0, "delta": {"content": before}, "finish_reason": None}]})
                                content_pending = content_pending[idx + len("<tool_call>") :]
                                in_tool_call = True
                                tool_call_buf = ""
                                # Notify UI immediately so tool-call drafting never looks frozen.
                                emit({"choices": [{"index": 0, "delta": {"content": ""}, "finish_reason": None}]})
                                continue
                            keep = _pending_tag_tail(content_pending, "<tool_call>")
                            safe = content_pending[: len(content_pending) - keep] if keep else content_pending
                            if safe:
                                emit({"choices": [{"index": 0, "delta": {"content": safe}, "finish_reason": None}]})
                            content_pending = content_pending[len(safe) :]
                            break
                        else:
                            end_idx = content_pending.find("</tool_call>")
                            if end_idx >= 0:
                                tool_call_buf += content_pending[:end_idx]
                                content_pending = content_pending[end_idx + len("</tool_call>") :]
                                in_tool_call = False
                                raw_tc = tool_call_buf
                                tool_call_buf = ""
                                parsed = parse_tool_call_payload(raw_tc)
                                if parsed is not None:
                                    if emit_tool_call(parsed[0], parsed[1]):
                                        return True
                                else:
                                    emit({"choices": [{"index": 0, "delta": {"content": "<tool_call>" + raw_tc + "</tool_call>"}, "finish_reason": None}]})
                                continue
                            tool_call_buf += content_pending
                            content_pending = ""
                            # If model wrote a complete balanced JSON tool call and forgot </tool_call>, emit & stop immediately!
                            bal = _extract_balanced_json(tool_call_buf)
                            if bal is not None:
                                parsed = parse_tool_call_payload(bal)
                                if parsed is not None:
                                    in_tool_call = False
                                    tool_call_buf = ""
                                    if emit_tool_call(parsed[0], parsed[1]):
                                        return True
                                    continue
                            # Safety cap: never silently swallow >4096 chars inside an unclosed <tool_call>.
                            if len(tool_call_buf) > 4096:
                                in_tool_call = False
                                emit({"choices": [{"index": 0, "delta": {"content": "<tool_call>" + tool_call_buf}, "finish_reason": None}]})
                                tool_call_buf = ""
                            break
                    if not in_tool_call:
                        if emitted_tool_calls > 0 and not allow_parallel:
                            return True
                        emitted_so_far = content_dec.emitted
                        if emitted_tool_calls == 0 and "```" in emitted_so_far and check_fenced_tool_call(emitted_so_far):
                            return True
                        # Stop immediately if a small model starts fabricating a tool response block.
                        if re.search(r"(?:\n|^)(?:Response from\s+\w|<tool_response\b|Tool Output:)", emitted_so_far):
                            finish_reason = "tool_calls" if emitted_tool_calls > 0 else "stop"
                            return True
                    return False

                for _step in range(max_new):
                    assert logits is not None
                    next_id = sample_next_token(
                        logits=logits,
                        recent_ids=recent_ids,
                        temperature=temperature,
                        top_p=top_p,
                        top_k=top_k,
                        min_p=min_p,
                        repeat_penalty=repeat_penalty,
                    )
                    if next_id in self.eos_ids:
                        finish_reason = "tool_calls" if emitted_tool_calls > 0 else "stop"
                        break

                    generated_ids.append(next_id)
                    recent_ids.append(next_id)

                    if next_id == self.think_start_id and not in_think and len(generated_ids) <= 2:
                        in_think = True
                        reason_dec.reset()
                    elif next_id == self.think_end_id and in_think:
                        rem = reason_dec.flush()
                        if rem:
                            emit({"choices": [{"index": 0, "delta": {"reasoning_content": rem}, "finish_reason": None}]})
                        in_think = False
                        strip_post_think_nl = True
                        content_dec.reset()
                    elif in_think:
                        think_tokens += 1
                        delta = reason_dec.push(next_id)
                        if delta:
                            emit({"choices": [{"index": 0, "delta": {"reasoning_content": delta}, "finish_reason": None}]})
                    else:
                        delta = content_dec.push(next_id)
                        if strip_post_think_nl and delta:
                            delta = delta.lstrip("\r\n")
                            if delta:
                                strip_post_think_nl = False
                        if delta:
                            stop_now = handle_content_text(delta)
                            if stop_now:
                                break
                            if stop_seqs and any(s in content_dec.emitted for s in stop_seqs):
                                finish_reason = "tool_calls" if emitted_tool_calls > 0 else "stop"
                                break

                    if self.kv_cache.seq_len + 1 >= self.ctx_size:
                        finish_reason = "length"
                        break
                    logits = self.model.forward_step([next_id], self.kv_cache, compute_logits=True)
                    self.cached_ids.append(next_id)

                    if in_think and reasoning_budget is not None and not budget_triggered and think_tokens >= reasoning_budget:
                        budget_triggered = True
                        rem = reason_dec.flush()
                        if rem:
                            emit({"choices": [{"index": 0, "delta": {"reasoning_content": rem}, "finish_reason": None}]})
                        inject_ids = self.tokenizer.encode(budget_msg, add_special_tokens=False) + [self.think_end_id]
                        inject_ids.extend(self.tokenizer.encode("\n", add_special_tokens=False))
                        if self.kv_cache.seq_len + len(inject_ids) >= self.ctx_size:
                            finish_reason = "length"
                            break
                        emit({"choices": [{"index": 0, "delta": {"reasoning_content": budget_msg}, "finish_reason": None}]})
                        # Step inject_ids 1 token at a time on the zero-allocation q_len==1 CUDA decode path
                        # so hitting reasoning_budget never triggers a 44 MiB prefill allocation or WDDM stall!
                        for idx_inj, inj_tid in enumerate(inject_ids):
                            logits = self.model.forward_step(
                                [inj_tid],
                                self.kv_cache,
                                compute_logits=(idx_inj == len(inject_ids) - 1),
                            )
                            self.cached_ids.append(inj_tid)
                        in_think = False
                        strip_post_think_nl = True
                        content_dec.reset()

                if in_think:
                    rem = reason_dec.flush()
                    if rem:
                        emit({"choices": [{"index": 0, "delta": {"reasoning_content": rem}, "finish_reason": None}]})
                else:
                    rem = content_dec.flush()
                    if strip_post_think_nl and rem:
                        rem = rem.lstrip("\r\n")
                    if rem:
                        handle_content_text(rem)
                    if tools_active:
                        if in_tool_call and tool_call_buf:
                            parsed = parse_tool_call_payload(tool_call_buf)
                            if parsed is not None:
                                tname, targs = parsed
                                tc_idx = emitted_tool_calls
                                emitted_tool_calls += 1
                                emit(
                                    {
                                        "choices": [
                                            {
                                                "index": 0,
                                                "delta": {
                                                    "tool_calls": [
                                                        {
                                                            "index": tc_idx,
                                                            "id": f"call_{uuid.uuid4().hex[:16]}",
                                                            "type": "function",
                                                            "function": {"name": tname, "arguments": targs},
                                                        }
                                                    ]
                                                },
                                                "finish_reason": None,
                                            }
                                        ]
                                    }
                                )
                                finish_reason = "tool_calls"
                            else:
                                emit({"choices": [{"index": 0, "delta": {"content": "<tool_call>" + tool_call_buf}, "finish_reason": None}]})
                        elif content_pending:
                            emit({"choices": [{"index": 0, "delta": {"content": content_pending}, "finish_reason": None}]})

                gen_count = len(generated_ids)
                gen_elapsed = max(1e-6, time.perf_counter() - t_gen_start)
                tps = gen_count / gen_elapsed
                emit(
                    {
                        "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
                        "timings": {"predicted_n": gen_count, "predicted_per_second": round(tps, 2)},
                        "usage": {
                            "prompt_tokens": prompt_len,
                            "completion_tokens": gen_count,
                            "total_tokens": prompt_len + gen_count,
                        },
                    }
                )
            except BaseException:
                self.kv_cache.clear(release=True)
                self.cached_ids = []
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                raise


def make_handler(runtime: OuroRuntime, api_key: str):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def _authorized(self) -> bool:
            if not api_key:
                return True
            hdr = self.headers.get("Authorization", "")
            return hdr.startswith("Bearer ") and hmac.compare_digest(hdr[7:], api_key)

        def _send_json(self, status: int, data: dict[str, Any]) -> None:
            raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> dict[str, Any]:
            cl = self.headers.get("Content-Length")
            if cl is None:
                raise ValueError("Missing Content-Length")
            length = int(cl)
            if length < 0 or length > MAX_BODY_BYTES:
                raise ValueError("Request body too large")
            raw = self.rfile.read(length)
            obj = json.loads(raw.decode("utf-8"))
            if not isinstance(obj, dict):
                raise ValueError("JSON object required")
            return obj

        def do_GET(self) -> None:
            if not self._authorized():
                return self._send_json(HTTPStatus.UNAUTHORIZED, {"error": {"message": "Unauthorized"}})
            path = self.path.split("?", 1)[0]
            if path == "/health":
                return self._send_json(HTTPStatus.OK, {"status": "ok"})
            if path == "/v1/models":
                return self._send_json(
                    HTTPStatus.OK,
                    {
                        "object": "list",
                        "data": [
                            {
                                "id": runtime.alias,
                                "object": "model",
                                "owned_by": "bytedance-ouro-local",
                                "meta": runtime.meta,
                            }
                        ],
                    },
                )
            return self._send_json(HTTPStatus.NOT_FOUND, {"error": {"message": "Not found"}})

        def do_POST(self) -> None:
            if not self._authorized():
                return self._send_json(HTTPStatus.UNAUTHORIZED, {"error": {"message": "Unauthorized"}})
            path = self.path.split("?", 1)[0]
            try:
                req = self._read_json()
            except Exception as exc:
                return self._send_json(HTTPStatus.BAD_REQUEST, {"error": {"message": str(exc)}})

            if path == "/v1/chat/completions/input_tokens":
                try:
                    n = runtime.count_input_tokens(req)
                    return self._send_json(HTTPStatus.OK, {"input_tokens": n})
                except Exception as exc:
                    return self._send_json(HTTPStatus.BAD_REQUEST, {"error": {"message": str(exc)}})

            if path != "/v1/chat/completions":
                return self._send_json(HTTPStatus.NOT_FOUND, {"error": {"message": "Not found"}})

            stream = bool(req.get("stream", False))
            if not stream:
                content_parts: list[str] = []
                reason_parts: list[str] = []
                tool_calls_out: list[dict[str, Any]] = []
                final_meta: dict[str, Any] = {}
                try:
                    def collect(ev: dict[str, Any]) -> None:
                        choices = ev.get("choices") or []
                        if choices:
                            d = choices[0].get("delta") or {}
                            if d.get("content"):
                                content_parts.append(d["content"])
                            if d.get("reasoning_content"):
                                reason_parts.append(d["reasoning_content"])
                            if d.get("tool_calls"):
                                for tc in d["tool_calls"]:
                                    tool_calls_out.append({
                                        "id": tc.get("id") or f"call_{uuid.uuid4().hex[:16]}",
                                        "type": tc.get("type") or "function",
                                        "function": tc.get("function") or {},
                                    })
                            if choices[0].get("finish_reason"):
                                final_meta["finish_reason"] = choices[0]["finish_reason"]
                        if "usage" in ev:
                            final_meta["usage"] = ev["usage"]
                        if "timings" in ev:
                            final_meta["timings"] = ev["timings"]

                    runtime.generate_events(req, collect)
                except OverflowError as exc:
                    return self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"error": {"type": "exceed_context_size_error", "message": str(exc)}},
                    )
                except (torch.cuda.OutOfMemoryError, MemoryError) as exc:
                    return self._send_json(
                        HTTPStatus.INTERNAL_SERVER_ERROR,
                        {"error": {"message": str(exc) or "Out of memory. Try a smaller context size or 4-bit NF4."}},
                    )
                except Exception as exc:
                    return self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": {"message": str(exc)}})

                msg: dict[str, Any] = {"role": "assistant", "content": "".join(content_parts)}
                if reason_parts:
                    msg["reasoning_content"] = "".join(reason_parts)
                if tool_calls_out:
                    msg["tool_calls"] = tool_calls_out
                return self._send_json(
                    HTTPStatus.OK,
                    {
                        "id": f"chatcmpl-{uuid.uuid4().hex[:16]}",
                        "object": "chat.completion",
                        "created": int(time.time()),
                        "model": runtime.alias,
                        "choices": [{"index": 0, "message": msg, "finish_reason": final_meta.get("finish_reason", "stop")}],
                        **({"usage": final_meta["usage"]} if "usage" in final_meta else {}),
                        **({"timings": final_meta["timings"]} if "timings" in final_meta else {}),
                    },
                )

            try:
                prompt_len = runtime.count_input_tokens(req)
                if prompt_len >= runtime.ctx_size:
                    raise OverflowError(
                        f"the request ({prompt_len} tokens) exceeds the available context size ({runtime.ctx_size})"
                    )
            except OverflowError as exc:
                return self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": {"type": "exceed_context_size_error", "message": str(exc)}},
                )
            except Exception as exc:
                return self._send_json(HTTPStatus.BAD_REQUEST, {"error": {"message": str(exc)}})

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True

            def write_sse(payload: dict[str, Any]) -> None:
                chunk = f"data: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")
                self.wfile.write(chunk)
                self.wfile.flush()

            try:
                runtime.generate_events(req, write_sse)
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return
            except (torch.cuda.OutOfMemoryError, MemoryError) as exc:
                try:
                    write_sse({"error": {"message": str(exc) or "Out of memory. Try a smaller context size or 4-bit NF4."}})
                except OSError:
                    pass
            except Exception as exc:
                try:
                    write_sse({"error": {"message": str(exc)}})
                except OSError:
                    pass

    return Handler


def _start_parent_watchdog(parent_pid: int) -> None:
    if parent_pid <= 0 or os.name != "nt":
        return

    def watch() -> None:
        SYNCHRONIZE = 0x00100000
        handle = ctypes.windll.kernel32.OpenProcess(SYNCHRONIZE, False, int(parent_pid))
        if not handle:
            os._exit(0)
        try:
            ctypes.windll.kernel32.WaitForSingleObject(handle, 0xFFFFFFFF)
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
        os._exit(0)

    threading.Thread(target=watch, daemon=True).start()


def main() -> int:
    parser = argparse.ArgumentParser(description="Loopback OpenAI-compatible server for local Ouro Thinking models.")
    parser.add_argument("--model-dir", required=True, help="Path to local Ouro HF model directory")
    parser.add_argument("--alias", required=True, help="Served model ID")
    parser.add_argument("--host", default="127.0.0.1", help="Loopback bind host")
    parser.add_argument("--port", type=int, required=True, help="Loopback bind port")
    parser.add_argument("--ctx-size", type=int, default=4096, help="Maximum context length")
    parser.add_argument("--loops", type=int, default=2, help="Universal Transformer recurrent steps (1-8)")
    parser.add_argument("--quant", choices=["nf4", "q5", "w5g64", "fp16", "bf16"], default="nf4", help="Weight precision")
    parser.add_argument("--kv-cache", choices=["int8", "fp16", "bf16"], default="int8", help="KV cache precision")
    parser.add_argument("--gpu-layers", default="auto", help="GPU layer count or 'auto'")
    parser.add_argument("--vram-budget-mib", type=float, default=0.0, help="Optional conservative VRAM budget in MiB")
    parser.add_argument("--early-exit-threshold", type=float, default=1.0, help="Adaptive early exit threshold")
    parser.add_argument("--parent-pid", type=int, default=0, help="Optional parent PID watchdog to prevent zombies")
    args = parser.parse_args()

    if args.host.lower() not in LOOPBACK_HOSTS:
        log(f"Refusing non-loopback host: {args.host}")
        return 2
    if not (1 <= args.loops <= 8):
        log(f"Invalid --loops {args.loops}; must be 1..8")
        return 2
    if args.parent_pid > 0:
        _start_parent_watchdog(args.parent_pid)

    gpu_layers: Optional[int] = None
    if str(args.gpu_layers).lower() != "auto":
        try:
            gpu_layers = int(args.gpu_layers)
        except ValueError:
            log(f"Invalid --gpu-layers: {args.gpu_layers}")
            return 2

    api_key = os.environ.get("LLAMA_API_KEY", "")
    try:
        runtime = OuroRuntime(
            model_dir=Path(args.model_dir),
            alias=args.alias,
            ctx_size=args.ctx_size,
            loops=args.loops,
            quant=args.quant,
            kv_mode=args.kv_cache,
            early_exit_threshold=args.early_exit_threshold,
            gpu_layers=gpu_layers,
            vram_budget_mib=(args.vram_budget_mib if args.vram_budget_mib > 0 else None),
        )
    except Exception as exc:
        log(f"Startup failed: {exc}")
        return 1

    server = ThreadingHTTPServer((args.host, args.port), make_handler(runtime, api_key))
    server.daemon_threads = True

    def stop_handler(_sig: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop_handler)
    signal.signal(signal.SIGINT, stop_handler)
    log(f"Listening on http://{args.host}:{args.port} (alias={args.alias})")
    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
