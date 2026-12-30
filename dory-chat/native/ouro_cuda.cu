// High-throughput sm_75 CUDA + AVX2/F16C inference kernels for ByteDance OuroForCausalLM.
// Implements exact Sandwich RMSNorm, RoPE, fused NF4-G64 & FP16 GEMV, direct INT8/FP16 KV
// FlashDecoding attention, fused SwiGLU, single-call C++ GPU layer/UT loop, and AVX2+F16C CPU GEMV.
// Compiled locally with existing CUDA nvcc + MSVC BuildTools; zero external downloads.

#include <cuda_runtime.h>
#include <cuda_fp16.h>
#include <stdint.h>
#include <math.h>
#include <immintrin.h>
#ifdef _OPENMP
#include <omp.h>
#endif

#define OURO_EXPORT extern "C" __declspec(dllexport)

// Exact Dettmers QLoRA NormalFloat4 (NF4) 16-entry codebook in [-1, 1].
__device__ __constant__ float d_NF4_LUT[16] = {
    -1.0f,
    -0.6961928009986877f,
    -0.5250730514526367f,
    -0.39491748809814453f,
    -0.28444138169288635f,
    -0.18477343022823334f,
    -0.09105003625154495f,
     0.0f,
     0.07958029955625534f,
     0.16093020141124725f,
     0.24611230194568634f,
     0.33791524171829224f,
     0.44070982933044434f,
     0.5626170039176941f,
     0.7229568362236023f,
     1.0f
};

// Midpoints between consecutive NF4 levels for O(1) branchless/fast quantization.
__device__ __constant__ float d_NF4_MID[15] = {
    -0.8480964004993439f,
    -0.6106329262256622f,
    -0.4599952697754156f,
    -0.33967943489551544f,
    -0.23460740596055984f,
    -0.13791173323988914f,
    -0.045525018125772476f,
     0.03979014977812767f,
     0.1202552504837513f,
     0.2035212516784668f,
     0.2920137718319893f,
     0.3893125355243683f,
     0.5016634166240692f,
     0.6427869199216366f,
     0.8614784181118011f
};

__device__ __forceinline__ float warp_reduce_sum(float v) {
    #pragma unroll
    for (int offset = 16; offset > 0; offset >>= 1) {
        v += __shfl_down_sync(0xffffffffu, v, offset);
    }
    return v;
}

__device__ __forceinline__ float warp_allreduce_max(float v) {
    #pragma unroll
    for (int offset = 16; offset > 0; offset >>= 1) {
        v = fmaxf(v, __shfl_xor_sync(0xffffffffu, v, offset));
    }
    return v;
}

__device__ __forceinline__ uint32_t quantize_nf4_scalar(float x) {
    // Binary search over 15 sorted midpoints (4 comparisons).
    int lo = 0, hi = 15;
    #pragma unroll
    for (int step = 0; step < 4; ++step) {
        int mid = (lo + hi) >> 1;
        if (x > d_NF4_MID[mid]) lo = mid + 1;
        else hi = mid;
    }
    return (uint32_t)lo;
}

// ---------------------------------------------------------------------------
// 1. NF4-G64 Quantize & Dequantize
// ---------------------------------------------------------------------------
__global__ void k_quantize_nf4_g64_f16(
    const __half* __restrict__ W,
    uint32_t* __restrict__ qweight,
    __half* __restrict__ scales,
    int N,
    int K
) {
    const int groups_per_row = K >> 6;
    const int total_groups = N * groups_per_row;
    const int warp_global = (blockIdx.x * blockDim.x + threadIdx.x) >> 5;
    const int lane = threadIdx.x & 31;
    if (warp_global >= total_groups) return;

    const int row = warp_global / groups_per_row;
    const int g = warp_global - row * groups_per_row;
    const int k_base = g * 64 + lane * 2;
    const __half* w_ptr = W + (size_t)row * K + k_base;

    float v0 = __half2float(w_ptr[0]);
    float v1 = __half2float(w_ptr[1]);
    float amax = warp_allreduce_max(fmaxf(fabsf(v0), fabsf(v1)));

    __half sc_h = __float2half(amax > 1e-8f ? amax : 1.0f);
    if (lane == 0) {
        scales[(size_t)row * groups_per_row + g] = sc_h;
    }
    float sc_f = __half2float(sc_h);
    float inv = (amax > 1e-8f && sc_f > 0.0f) ? (1.0f / sc_f) : 0.0f;

    uint32_t q0 = quantize_nf4_scalar(v0 * inv);
    uint32_t q1 = quantize_nf4_scalar(v1 * inv);
    uint32_t b = q0 | (q1 << 4);

    uint32_t b1 = __shfl_down_sync(0xffffffffu, b, 1);
    uint32_t b2 = __shfl_down_sync(0xffffffffu, b, 2);
    uint32_t b3 = __shfl_down_sync(0xffffffffu, b, 3);
    if ((lane & 3) == 0) {
        uint32_t packed = b | (b1 << 8) | (b2 << 16) | (b3 << 24);
        qweight[(size_t)row * (K >> 3) + g * 8 + (lane >> 2)] = packed;
    }
}

__global__ void k_dequant_nf4_g64_f16(
    const uint32_t* __restrict__ qweight,
    const __half* __restrict__ scales,
    __half* __restrict__ out,
    int N,
    int K
) {
    const int k8_per_row = K >> 3;
    const size_t total = (size_t)N * k8_per_row;
    const size_t idx = (size_t)blockIdx.x * blockDim.x + threadIdx.x;
    if (idx >= total) return;

    const size_t row = idx / k8_per_row;
    const size_t k8 = idx - row * k8_per_row;
    const uint32_t packed = qweight[idx];
    const float sc = __half2float(scales[row * (K >> 6) + (k8 >> 3)]);

    __half vals[8];
    #pragma unroll
    for (int j = 0; j < 8; ++j) {
        vals[j] = __float2half(d_NF4_LUT[(packed >> (j * 4)) & 0xFu] * sc);
    }
    reinterpret_cast<uint4*>(out)[idx] = *reinterpret_cast<const uint4*>(vals);
}

// ---------------------------------------------------------------------------
// 1b. W4G64 Asymmetric (q * scale + zero, group=64) Quantize, Dequantize & GEMV
// Zero-LUT hardware arithmetic (same family as DoryPack-W4G64 / llama.cpp Q4_1).
// ---------------------------------------------------------------------------
__global__ void k_quantize_w4g64_f16(
    const __half* __restrict__ W,
    uint32_t* __restrict__ qweight,
    __half2* __restrict__ scale_zero, // [N, K/64] (x = scale, y = min/zero)
    int N,
    int K
) {
    const int groups_per_row = K >> 6;
    const int total_groups = N * groups_per_row;
    const int warp_global = (blockIdx.x * blockDim.x + threadIdx.x) >> 5;
    const int lane = threadIdx.x & 31;
    if (warp_global >= total_groups) return;

    const int row = warp_global / groups_per_row;
    const int g = warp_global - row * groups_per_row;
    const __half* w_ptr = W + (size_t)row * K + g * 64 + lane * 2;

    float v0 = __half2float(w_ptr[0]);
    float v1 = __half2float(w_ptr[1]);
    float vmax = warp_allreduce_max(fmaxf(v0, v1));
    float vmin = -warp_allreduce_max(fmaxf(-v0, -v1));

    float span = vmax - vmin;
    float sc = (span > 1e-8f) ? (span / 15.0f) : 0.0f;
    __half2 sz = __floats2half2_rn(sc, vmin);
    if (lane == 0) {
        scale_zero[(size_t)row * groups_per_row + g] = sz;
    }
    float2 szf = __half22float2(sz);
    float inv = (szf.x > 1e-8f) ? (1.0f / szf.x) : 0.0f;

    uint32_t q0 = (uint32_t)fminf(15.0f, fmaxf(0.0f, rintf((v0 - szf.y) * inv)));
    uint32_t q1 = (uint32_t)fminf(15.0f, fmaxf(0.0f, rintf((v1 - szf.y) * inv)));
    // Interleaved layout for Marlin 0x64006400 HFMA2 unpacking:
    // low 16 bits hold even nibbles [q0, q2, q4, q6], high 16 bits hold odd nibbles [q1, q3, q5, q7].
    uint32_t e0 = q0, o0 = q1;
    uint32_t e1 = __shfl_down_sync(0xffffffffu, e0, 1);
    uint32_t o1 = __shfl_down_sync(0xffffffffu, o0, 1);
    uint32_t e2 = __shfl_down_sync(0xffffffffu, e0, 2);
    uint32_t o2 = __shfl_down_sync(0xffffffffu, o0, 2);
    uint32_t e3 = __shfl_down_sync(0xffffffffu, e0, 3);
    uint32_t o3 = __shfl_down_sync(0xffffffffu, o0, 3);
    if ((lane & 3) == 0) {
        uint32_t lo16 = e0 | (e1 << 4) | (e2 << 8) | (e3 << 12);
        uint32_t hi16 = o0 | (o1 << 4) | (o2 << 8) | (o3 << 12);
        qweight[(size_t)row * (K >> 3) + g * 8 + (lane >> 2)] = lo16 | (hi16 << 16);
    }
}

__global__ void k_dequant_w4g64_f16(
    const uint32_t* __restrict__ qweight,
    const __half2* __restrict__ scale_zero,
    __half* __restrict__ out,
    int N,
    int K
) {
    const int k8_per_row = K >> 3;
    const size_t total = (size_t)N * k8_per_row;
    const size_t idx = (size_t)blockIdx.x * blockDim.x + threadIdx.x;
    if (idx >= total) return;

    const size_t row = idx / k8_per_row;
    const size_t k8 = idx - row * k8_per_row;
    const uint32_t packed = qweight[idx];
    const float2 sz = __half22float2(scale_zero[row * (K >> 6) + (k8 >> 3)]);

    __half vals[8];
    #pragma unroll
    for (int p = 0; p < 4; ++p) {
        float qe = (float)((packed >> (p * 4)) & 0xFu);
        float qo = (float)((packed >> (16 + p * 4)) & 0xFu);
        vals[p * 2 + 0] = __float2half(fmaf(qe, sz.x, sz.y));
        vals[p * 2 + 1] = __float2half(fmaf(qo, sz.x, sz.y));
    }
    reinterpret_cast<uint4*>(out)[idx] = *reinterpret_cast<const uint4*>(vals);
}

__device__ __forceinline__ uint32_t lop3_mask_or_6400(uint32_t a) {
    uint32_t out;
    // Hardware Turing LOP3: (a & 0x000F000F) | 0x64006400 in 1 instruction (0xEA = (A & B) | C).
    asm("lop3.b32 %0, %1, 0x000F000F, 0x64006400, 0xEA;" : "=r"(out) : "r"(a));
    return out;
}

template <int WARPS, bool F32_OUT>
__global__ void k_w4g64_gemv_1row_v8(
    const uint32_t* __restrict__ qweight,
    const __half2* __restrict__ scale_zero,
    const __half* __restrict__ x,
    void* __restrict__ y_out,
    int N,
    int K
) {
    __shared__ float s_xsum[128]; // 512 B max (supports up to K=8192) -> 100% SM occupancy even at K=5632
    const int tid = threadIdx.x;
    const int warp_id = tid >> 5;
    const int lane = tid & 31;
    const int n_groups = K >> 6;
    const uint4* x4 = reinterpret_cast<const uint4*>(x);

    for (int g = tid; g < n_groups; g += WARPS * 32) {
        __half2 s2 = __float2half2_rn(0.0f);
        const uint4* xg = x4 + g * 8;
        #pragma unroll
        for (int j = 0; j < 8; ++j) {
            uint4 v = __ldg(xg + j);
            const __half2* h = reinterpret_cast<const __half2*>(&v);
            s2 = __hadd2(s2, __hadd2(__hadd2(h[0], h[1]), __hadd2(h[2], h[3])));
        }
        float2 sf = __half22float2(s2);
        s_xsum[g] = sf.x + sf.y;
    }
    __syncthreads();

    const int row = blockIdx.x * WARPS + warp_id;
    if (row >= N) return;

    const int k16_total = K >> 4;
    const uint2* qw2 = reinterpret_cast<const uint2*>(qweight + (size_t)row * (K >> 3));
    const __half2* sz_row = scale_zero + (size_t)row * n_groups;
    const __half2 c1024 = __halves2half2(__float2half(-1024.0f), __float2half(-1024.0f));

    float acc = 0.0f;
    for (int k16 = lane; k16 < k16_total; k16 += 32) {
        const int g = k16 >> 2;
        uint2 pk = __ldg(qw2 + k16);
        float2 sz = __half22float2(__ldg(sz_row + g));
        uint4 xv0 = __ldg(x4 + k16 * 2 + 0);
        uint4 xv1 = __ldg(x4 + k16 * 2 + 1);
        const __half2* h0 = reinterpret_cast<const __half2*>(&xv0);
        const __half2* h1 = reinterpret_cast<const __half2*>(&xv1);

        __half2 q_dot2 = __float2half2_rn(0.0f);
        uint32_t ux = pk.x, uy = pk.y;
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            uint32_t u0 = lop3_mask_or_6400(ux);
            uint32_t u1 = lop3_mask_or_6400(uy);
            q_dot2 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u0), c1024), h0[p], q_dot2);
            q_dot2 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u1), c1024), h1[p], q_dot2);
            ux >>= 4; uy >>= 4;
        }
        float2 qdf = __half22float2(q_dot2);
        acc = fmaf(sz.x, qdf.x + qdf.y, acc);
        if ((lane & 3) == 0) acc = fmaf(sz.y, s_xsum[g], acc);
    }

    acc = warp_reduce_sum(acc);
    if (lane == 0) {
        if (F32_OUT) reinterpret_cast<float*>(y_out)[row] = acc;
        else reinterpret_cast<__half*>(y_out)[row] = __float2half(acc);
    }
}

template <int WARPS, bool F32_OUT>
__global__ void k_w4g64_gemv_2row_v8(
    const uint32_t* __restrict__ qweight,
    const __half2* __restrict__ scale_zero,
    const __half* __restrict__ x,
    void* __restrict__ y_out,
    int N,
    int K
) {
    __shared__ float s_xsum[128];
    const int tid = threadIdx.x;
    const int warp_id = tid >> 5;
    const int lane = tid & 31;
    const int n_groups = K >> 6;
    const uint4* x4 = reinterpret_cast<const uint4*>(x);

    for (int g = tid; g < n_groups; g += WARPS * 32) {
        __half2 s2 = __float2half2_rn(0.0f);
        const uint4* xg = x4 + g * 8;
        #pragma unroll
        for (int j = 0; j < 8; ++j) {
            uint4 v = __ldg(xg + j);
            const __half2* h = reinterpret_cast<const __half2*>(&v);
            s2 = __hadd2(s2, __hadd2(__hadd2(h[0], h[1]), __hadd2(h[2], h[3])));
        }
        float2 sf = __half22float2(s2);
        s_xsum[g] = sf.x + sf.y;
    }
    __syncthreads();

    const int row0 = (blockIdx.x * WARPS + warp_id) * 2;
    if (row0 >= N) return;
    const int row1 = (row0 + 1 < N) ? (row0 + 1) : row0;

    const int k16_total = K >> 4;
    const uint2* qw2_0 = reinterpret_cast<const uint2*>(qweight + (size_t)row0 * (K >> 3));
    const uint2* qw2_1 = reinterpret_cast<const uint2*>(qweight + (size_t)row1 * (K >> 3));
    const __half2* sz_0 = scale_zero + (size_t)row0 * n_groups;
    const __half2* sz_1 = scale_zero + (size_t)row1 * n_groups;
    const __half2 c1024 = __halves2half2(__float2half(-1024.0f), __float2half(-1024.0f));

    float acc0 = 0.0f, acc1 = 0.0f;
    for (int k16 = lane; k16 < k16_total; k16 += 32) {
        const int g = k16 >> 2;
        uint2 pk0 = __ldg(qw2_0 + k16);
        uint2 pk1 = __ldg(qw2_1 + k16);
        uint4 xv0 = __ldg(x4 + k16 * 2 + 0);
        uint4 xv1 = __ldg(x4 + k16 * 2 + 1);
        const __half2* h0 = reinterpret_cast<const __half2*>(&xv0);
        const __half2* h1 = reinterpret_cast<const __half2*>(&xv1);
        float2 sz0 = __half22float2(__ldg(sz_0 + g));
        float2 sz1 = __half22float2(__ldg(sz_1 + g));

        __half2 d0 = __float2half2_rn(0.0f), d1 = __float2half2_rn(0.0f);
        uint32_t ax = pk0.x, ay = pk0.y, bx = pk1.x, by = pk1.y;
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            uint32_t u0 = lop3_mask_or_6400(ax), u1 = lop3_mask_or_6400(ay);
            d0 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u0), c1024), h0[p], d0);
            d0 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u1), c1024), h1[p], d0);
            uint32_t v0 = lop3_mask_or_6400(bx), v1 = lop3_mask_or_6400(by);
            d1 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&v0), c1024), h0[p], d1);
            d1 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&v1), c1024), h1[p], d1);
            ax >>= 4; ay >>= 4; bx >>= 4; by >>= 4;
        }
        float2 f0 = __half22float2(d0), f1 = __half22float2(d1);
        acc0 = fmaf(sz0.x, f0.x + f0.y, acc0);
        acc1 = fmaf(sz1.x, f1.x + f1.y, acc1);
        if ((lane & 3) == 0) {
            float xs = s_xsum[g];
            acc0 = fmaf(sz0.y, xs, acc0);
            acc1 = fmaf(sz1.y, xs, acc1);
        }
    }

    acc0 = warp_reduce_sum(acc0);
    acc1 = warp_reduce_sum(acc1);
    if (lane == 0) {
        if (F32_OUT) {
            reinterpret_cast<float*>(y_out)[row0] = acc0;
            if (row0 + 1 < N) reinterpret_cast<float*>(y_out)[row0 + 1] = acc1;
        } else {
            reinterpret_cast<__half*>(y_out)[row0] = __float2half(acc0);
            if (row0 + 1 < N) reinterpret_cast<__half*>(y_out)[row0 + 1] = __float2half(acc1);
        }
    }
}

// ---------------------------------------------------------------------------
// 1c. W5G64 Asymmetric 5-bit (q in 0..31, q * scale + zero, group=64)
// Split into lo4 (interleaved uint32[N, K/8]) + hi1 (interleaved uint32[N, K/32]).
// Uses IEEE-754 FP16 0x6400|q == fp16(1024+q) exact for all q in 0..31!
// ---------------------------------------------------------------------------
__global__ void k_quantize_w5g64_f16(
    const __half* __restrict__ W,
    uint32_t* __restrict__ q_lo4,
    uint32_t* __restrict__ q_hi1,
    __half2* __restrict__ scale_zero,
    int N,
    int K
) {
    const int groups_per_row = K >> 6;
    const int total_groups = N * groups_per_row;
    const int warp_global = (blockIdx.x * blockDim.x + threadIdx.x) >> 5;
    const int lane = threadIdx.x & 31;
    if (warp_global >= total_groups) return;

    const int row = warp_global / groups_per_row;
    const int g = warp_global - row * groups_per_row;
    const __half* w_ptr = W + (size_t)row * K + g * 64 + lane * 2;

    float v0 = __half2float(w_ptr[0]);
    float v1 = __half2float(w_ptr[1]);
    float vmax = warp_allreduce_max(fmaxf(v0, v1));
    float vmin = -warp_allreduce_max(fmaxf(-v0, -v1));

    float span = vmax - vmin;
    float sc = (span > 1e-8f) ? (span / 31.0f) : 0.0f;
    __half2 sz = __floats2half2_rn(sc, vmin);
    if (lane == 0) {
        scale_zero[(size_t)row * groups_per_row + g] = sz;
    }
    float2 szf = __half22float2(sz);
    float inv = (szf.x > 1e-8f) ? (1.0f / szf.x) : 0.0f;

    uint32_t q0 = (uint32_t)fminf(31.0f, fmaxf(0.0f, rintf((v0 - szf.y) * inv)));
    uint32_t q1 = (uint32_t)fminf(31.0f, fmaxf(0.0f, rintf((v1 - szf.y) * inv)));

    uint32_t e0 = q0 & 0xFu, o0 = q1 & 0xFu;
    uint32_t he0 = (q0 >> 4) & 1u, ho0 = (q1 >> 4) & 1u;

    uint32_t e1 = __shfl_down_sync(0xffffffffu, e0, 1), o1 = __shfl_down_sync(0xffffffffu, o0, 1);
    uint32_t e2 = __shfl_down_sync(0xffffffffu, e0, 2), o2 = __shfl_down_sync(0xffffffffu, o0, 2);
    uint32_t e3 = __shfl_down_sync(0xffffffffu, e0, 3), o3 = __shfl_down_sync(0xffffffffu, o0, 3);
    uint32_t he1 = __shfl_down_sync(0xffffffffu, he0, 1), ho1 = __shfl_down_sync(0xffffffffu, ho0, 1);
    uint32_t he2 = __shfl_down_sync(0xffffffffu, he0, 2), ho2 = __shfl_down_sync(0xffffffffu, ho0, 2);
    uint32_t he3 = __shfl_down_sync(0xffffffffu, he0, 3), ho3 = __shfl_down_sync(0xffffffffu, ho0, 3);

    uint32_t hb = 0;
    if ((lane & 3) == 0) {
        uint32_t lo16 = e0 | (e1 << 4) | (e2 << 8) | (e3 << 12);
        uint32_t hi16 = o0 | (o1 << 4) | (o2 << 8) | (o3 << 12);
        q_lo4[(size_t)row * (K >> 3) + g * 8 + (lane >> 2)] = lo16 | (hi16 << 16);
        // 8 high bits for this 8-element block: bits 0..3 = even [he0..he3], bits 4..7 = odd [ho0..ho3]
        hb = he0 | (he1 << 1) | (he2 << 2) | (he3 << 3) | (ho0 << 4) | (ho1 << 5) | (ho2 << 6) | (ho3 << 7);
    }
    // Pack 4 consecutive 8-bit hi-bytes (lanes 0,4,8,12 -> word 0; lanes 16,20,24,28 -> word 1) into uint32!
    uint32_t hb1 = __shfl_down_sync(0xffffffffu, hb, 4);
    uint32_t hb2 = __shfl_down_sync(0xffffffffu, hb, 8);
    uint32_t hb3 = __shfl_down_sync(0xffffffffu, hb, 12);
    if ((lane & 15) == 0) {
        uint32_t hword = hb | (hb1 << 8) | (hb2 << 16) | (hb3 << 24);
        q_hi1[(size_t)row * (K >> 5) + g * 2 + (lane >> 4)] = hword;
    }
}

__global__ void k_dequant_w5g64_f16(
    const uint32_t* __restrict__ q_lo4,
    const uint32_t* __restrict__ q_hi1,
    const __half2* __restrict__ scale_zero,
    __half* __restrict__ out,
    int N,
    int K
) {
    const int k8_per_row = K >> 3;
    const size_t total = (size_t)N * k8_per_row;
    const size_t idx = (size_t)blockIdx.x * blockDim.x + threadIdx.x;
    if (idx >= total) return;

    const size_t row = idx / k8_per_row;
    const size_t k8 = idx - row * k8_per_row;
    const uint32_t packed = q_lo4[idx];
    const uint32_t hword = q_hi1[row * (K >> 5) + (k8 >> 2)];
    const uint32_t hb = (hword >> ((k8 & 3) * 8)) & 0xFFu;
    const float2 sz = __half22float2(scale_zero[row * (K >> 6) + (k8 >> 3)]);

    __half vals[8];
    #pragma unroll
    for (int p = 0; p < 4; ++p) {
        uint32_t qe = ((packed >> (p * 4)) & 0xFu) | (((hb >> p) & 1u) << 4);
        uint32_t qo = ((packed >> (16 + p * 4)) & 0xFu) | (((hb >> (4 + p)) & 1u) << 4);
        vals[p * 2 + 0] = __float2half(fmaf((float)qe, sz.x, sz.y));
        vals[p * 2 + 1] = __float2half(fmaf((float)qo, sz.x, sz.y));
    }
    reinterpret_cast<uint4*>(out)[idx] = *reinterpret_cast<const uint4*>(vals);
}

template <int WARPS, bool F32_OUT>
__global__ void k_w5g64_gemv_1row_v8(
    const uint32_t* __restrict__ q_lo4,
    const uint32_t* __restrict__ q_hi1,
    const __half2* __restrict__ scale_zero,
    const __half* __restrict__ x,
    void* __restrict__ y_out,
    int N,
    int K
) {
    __shared__ float s_xsum[128];
    const int tid = threadIdx.x;
    const int warp_id = tid >> 5;
    const int lane = tid & 31;
    const int n_groups = K >> 6;
    const uint4* x4 = reinterpret_cast<const uint4*>(x);

    for (int g = tid; g < n_groups; g += WARPS * 32) {
        __half2 s2 = __float2half2_rn(0.0f);
        const uint4* xg = x4 + g * 8;
        #pragma unroll
        for (int j = 0; j < 8; ++j) {
            uint4 v = __ldg(xg + j);
            const __half2* h = reinterpret_cast<const __half2*>(&v);
            s2 = __hadd2(s2, __hadd2(__hadd2(h[0], h[1]), __hadd2(h[2], h[3])));
        }
        float2 sf = __half22float2(s2);
        s_xsum[g] = sf.x + sf.y;
    }
    __syncthreads();

    const int row = blockIdx.x * WARPS + warp_id;
    if (row >= N) return;

    const int k16_total = K >> 4;
    const uint2* qw2 = reinterpret_cast<const uint2*>(q_lo4 + (size_t)row * (K >> 3));
    const uint16_t* qh16 = reinterpret_cast<const uint16_t*>(q_hi1 + (size_t)row * (K >> 5));
    const __half2* sz_row = scale_zero + (size_t)row * n_groups;
    const __half2 c1024 = __halves2half2(__float2half(-1024.0f), __float2half(-1024.0f));

    float acc = 0.0f;
    for (int k16 = lane; k16 < k16_total; k16 += 32) {
        const int g = k16 >> 2;
        uint2 pk = __ldg(qw2 + k16);
        uint32_t hb16 = (uint32_t)__ldg(qh16 + k16);
        uint32_t hb0 = hb16 & 0xFFu;
        uint32_t hb1 = (hb16 >> 8) & 0xFFu;
        float2 sz = __half22float2(__ldg(sz_row + g));
        uint4 xv0 = __ldg(x4 + k16 * 2 + 0);
        uint4 xv1 = __ldg(x4 + k16 * 2 + 1);
        const __half2* h0 = reinterpret_cast<const __half2*>(&xv0);
        const __half2* h1 = reinterpret_cast<const __half2*>(&xv1);

        __half2 q_dot2 = __float2half2_rn(0.0f);
        uint32_t ux = pk.x, uy = pk.y;
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            uint32_t u0 = lop3_mask_or_6400(ux) | ((hb0 & 1u) << 4) | ((hb0 & 16u) << 16);
            uint32_t u1 = lop3_mask_or_6400(uy) | ((hb1 & 1u) << 4) | ((hb1 & 16u) << 16);
            q_dot2 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u0), c1024), h0[p], q_dot2);
            q_dot2 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u1), c1024), h1[p], q_dot2);
            ux >>= 4; uy >>= 4; hb0 >>= 1; hb1 >>= 1;
        }
        float2 qdf = __half22float2(q_dot2);
        acc = fmaf(sz.x, qdf.x + qdf.y, acc);
        if ((lane & 3) == 0) acc = fmaf(sz.y, s_xsum[g], acc);
    }

    acc = warp_reduce_sum(acc);
    if (lane == 0) {
        if (F32_OUT) reinterpret_cast<float*>(y_out)[row] = acc;
        else reinterpret_cast<__half*>(y_out)[row] = __float2half(acc);
    }
}

template <int WARPS, bool F32_OUT>
__global__ void k_w5g64_gemv_2row_v8(
    const uint32_t* __restrict__ q_lo4,
    const uint32_t* __restrict__ q_hi1,
    const __half2* __restrict__ scale_zero,
    const __half* __restrict__ x,
    void* __restrict__ y_out,
    int N,
    int K
) {
    __shared__ float s_xsum[128];
    const int tid = threadIdx.x;
    const int warp_id = tid >> 5;
    const int lane = tid & 31;
    const int n_groups = K >> 6;
    const uint4* x4 = reinterpret_cast<const uint4*>(x);

    for (int g = tid; g < n_groups; g += WARPS * 32) {
        __half2 s2 = __float2half2_rn(0.0f);
        const uint4* xg = x4 + g * 8;
        #pragma unroll
        for (int j = 0; j < 8; ++j) {
            uint4 v = __ldg(xg + j);
            const __half2* h = reinterpret_cast<const __half2*>(&v);
            s2 = __hadd2(s2, __hadd2(__hadd2(h[0], h[1]), __hadd2(h[2], h[3])));
        }
        float2 sf = __half22float2(s2);
        s_xsum[g] = sf.x + sf.y;
    }
    __syncthreads();

    const int row0 = (blockIdx.x * WARPS + warp_id) * 2;
    if (row0 >= N) return;
    const int row1 = (row0 + 1 < N) ? (row0 + 1) : row0;

    const int k16_total = K >> 4;
    const uint2* qw2_0 = reinterpret_cast<const uint2*>(q_lo4 + (size_t)row0 * (K >> 3));
    const uint2* qw2_1 = reinterpret_cast<const uint2*>(q_lo4 + (size_t)row1 * (K >> 3));
    const uint16_t* qh16_0 = reinterpret_cast<const uint16_t*>(q_hi1 + (size_t)row0 * (K >> 5));
    const uint16_t* qh16_1 = reinterpret_cast<const uint16_t*>(q_hi1 + (size_t)row1 * (K >> 5));
    const __half2* sz_0 = scale_zero + (size_t)row0 * n_groups;
    const __half2* sz_1 = scale_zero + (size_t)row1 * n_groups;
    const __half2 c1024 = __halves2half2(__float2half(-1024.0f), __float2half(-1024.0f));

    float acc0 = 0.0f, acc1 = 0.0f;
    for (int k16 = lane; k16 < k16_total; k16 += 32) {
        const int g = k16 >> 2;
        uint2 pk0 = __ldg(qw2_0 + k16);
        uint2 pk1 = __ldg(qw2_1 + k16);
        uint32_t h0_16 = (uint32_t)__ldg(qh16_0 + k16);
        uint32_t h1_16 = (uint32_t)__ldg(qh16_1 + k16);
        uint32_t a_hb0 = h0_16 & 0xFFu, a_hb1 = (h0_16 >> 8) & 0xFFu;
        uint32_t b_hb0 = h1_16 & 0xFFu, b_hb1 = (h1_16 >> 8) & 0xFFu;
        uint4 xv0 = __ldg(x4 + k16 * 2 + 0);
        uint4 xv1 = __ldg(x4 + k16 * 2 + 1);
        const __half2* h0 = reinterpret_cast<const __half2*>(&xv0);
        const __half2* h1 = reinterpret_cast<const __half2*>(&xv1);
        float2 sz0 = __half22float2(__ldg(sz_0 + g));
        float2 sz1 = __half22float2(__ldg(sz_1 + g));

        __half2 d0 = __float2half2_rn(0.0f), d1 = __float2half2_rn(0.0f);
        uint32_t ax = pk0.x, ay = pk0.y, bx = pk1.x, by = pk1.y;
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            uint32_t u0 = lop3_mask_or_6400(ax) | ((a_hb0 & 1u) << 4) | ((a_hb0 & 16u) << 16);
            uint32_t u1 = lop3_mask_or_6400(ay) | ((a_hb1 & 1u) << 4) | ((a_hb1 & 16u) << 16);
            d0 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u0), c1024), h0[p], d0);
            d0 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u1), c1024), h1[p], d0);
            uint32_t v0 = lop3_mask_or_6400(bx) | ((b_hb0 & 1u) << 4) | ((b_hb0 & 16u) << 16);
            uint32_t v1 = lop3_mask_or_6400(by) | ((b_hb1 & 1u) << 4) | ((b_hb1 & 16u) << 16);
            d1 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&v0), c1024), h0[p], d1);
            d1 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&v1), c1024), h1[p], d1);
            ax >>= 4; ay >>= 4; bx >>= 4; by >>= 4;
            a_hb0 >>= 1; a_hb1 >>= 1; b_hb0 >>= 1; b_hb1 >>= 1;
        }
        float2 f0 = __half22float2(d0), f1 = __half22float2(d1);
        acc0 = fmaf(sz0.x, f0.x + f0.y, acc0);
        acc1 = fmaf(sz1.x, f1.x + f1.y, acc1);
        if ((lane & 3) == 0) {
            float xs = s_xsum[g];
            acc0 = fmaf(sz0.y, xs, acc0);
            acc1 = fmaf(sz1.y, xs, acc1);
        }
    }

    acc0 = warp_reduce_sum(acc0);
    acc1 = warp_reduce_sum(acc1);
    if (lane == 0) {
        if (F32_OUT) {
            reinterpret_cast<float*>(y_out)[row0] = acc0;
            if (row0 + 1 < N) reinterpret_cast<float*>(y_out)[row0 + 1] = acc1;
        } else {
            reinterpret_cast<__half*>(y_out)[row0] = __float2half(acc0);
            if (row0 + 1 < N) reinterpret_cast<__half*>(y_out)[row0 + 1] = __float2half(acc1);
        }
    }
}

// 2-warps-per-row (8 warps = 4 rows/block -> 512 blocks for N=2048) for o_proj (2048x2048) & down_proj (2048x5632).
template <bool F32_OUT>
__global__ void k_w4g64_gemv_2warp_v9(
    const uint32_t* __restrict__ qweight,
    const __half2* __restrict__ scale_zero,
    const __half* __restrict__ x,
    void* __restrict__ y_out,
    int N,
    int K
) {
    __shared__ float s_xsum[128];
    __shared__ float s_part[8];
    const int tid = threadIdx.x;
    const int warp_id = tid >> 5;   // 0..7
    const int lane = tid & 31;
    const int local_row = warp_id >> 1; // 0..3
    const int half_id = warp_id & 1;    // 0 or 1
    const int n_groups = K >> 6;
    const uint4* x4 = reinterpret_cast<const uint4*>(x);

    for (int g = tid; g < n_groups; g += 256) {
        __half2 s2 = __float2half2_rn(0.0f);
        const uint4* xg = x4 + g * 8;
        #pragma unroll
        for (int j = 0; j < 8; ++j) {
            uint4 v = __ldg(xg + j);
            const __half2* h = reinterpret_cast<const __half2*>(&v);
            s2 = __hadd2(s2, __hadd2(__hadd2(h[0], h[1]), __hadd2(h[2], h[3])));
        }
        float2 sf = __half22float2(s2);
        s_xsum[g] = sf.x + sf.y;
    }
    __syncthreads();

    const int row = blockIdx.x * 4 + local_row;
    float acc = 0.0f;
    if (row < N) {
        const int k16_total = K >> 4;
        const uint2* qw2 = reinterpret_cast<const uint2*>(qweight + (size_t)row * (K >> 3));
        const __half2* sz_row = scale_zero + (size_t)row * n_groups;
        const __half2 c1024 = __halves2half2(__float2half(-1024.0f), __float2half(-1024.0f));
        for (int k16 = half_id * 32 + lane; k16 < k16_total; k16 += 64) {
            const int g = k16 >> 2;
            uint2 pk = __ldg(qw2 + k16);
            float2 sz = __half22float2(__ldg(sz_row + g));
            uint4 xv0 = __ldg(x4 + k16 * 2 + 0);
            uint4 xv1 = __ldg(x4 + k16 * 2 + 1);
            const __half2* h0 = reinterpret_cast<const __half2*>(&xv0);
            const __half2* h1 = reinterpret_cast<const __half2*>(&xv1);
            __half2 q_dot2 = __float2half2_rn(0.0f);
            uint32_t ux = pk.x, uy = pk.y;
            #pragma unroll
            for (int p = 0; p < 4; ++p) {
                uint32_t u0 = lop3_mask_or_6400(ux);
                uint32_t u1 = lop3_mask_or_6400(uy);
                q_dot2 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u0), c1024), h0[p], q_dot2);
                q_dot2 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u1), c1024), h1[p], q_dot2);
                ux >>= 4; uy >>= 4;
            }
            float2 qdf = __half22float2(q_dot2);
            acc = fmaf(sz.x, qdf.x + qdf.y, acc);
            if ((lane & 3) == 0) acc = fmaf(sz.y, s_xsum[g], acc);
        }
        acc = warp_reduce_sum(acc);
    }
    if (lane == 0) s_part[warp_id] = acc;
    __syncthreads();
    if (half_id == 0 && lane == 0 && row < N) {
        float sum = s_part[local_row * 2] + s_part[local_row * 2 + 1];
        if (F32_OUT) reinterpret_cast<float*>(y_out)[row] = sum;
        else reinterpret_cast<__half*>(y_out)[row] = __float2half(sum);
    }
}

template <bool F32_OUT>
__global__ void k_w5g64_gemv_2warp_v9(
    const uint32_t* __restrict__ q_lo4,
    const uint32_t* __restrict__ q_hi1,
    const __half2* __restrict__ scale_zero,
    const __half* __restrict__ x,
    void* __restrict__ y_out,
    int N,
    int K
) {
    __shared__ float s_xsum[128];
    __shared__ float s_part[8];
    const int tid = threadIdx.x;
    const int warp_id = tid >> 5;
    const int lane = tid & 31;
    const int local_row = warp_id >> 1;
    const int half_id = warp_id & 1;
    const int n_groups = K >> 6;
    const uint4* x4 = reinterpret_cast<const uint4*>(x);

    for (int g = tid; g < n_groups; g += 256) {
        __half2 s2 = __float2half2_rn(0.0f);
        const uint4* xg = x4 + g * 8;
        #pragma unroll
        for (int j = 0; j < 8; ++j) {
            uint4 v = __ldg(xg + j);
            const __half2* h = reinterpret_cast<const __half2*>(&v);
            s2 = __hadd2(s2, __hadd2(__hadd2(h[0], h[1]), __hadd2(h[2], h[3])));
        }
        float2 sf = __half22float2(s2);
        s_xsum[g] = sf.x + sf.y;
    }
    __syncthreads();

    const int row = blockIdx.x * 4 + local_row;
    float acc = 0.0f;
    if (row < N) {
        const int k16_total = K >> 4;
        const uint2* qw2 = reinterpret_cast<const uint2*>(q_lo4 + (size_t)row * (K >> 3));
        const uint16_t* qh16 = reinterpret_cast<const uint16_t*>(q_hi1 + (size_t)row * (K >> 5));
        const __half2* sz_row = scale_zero + (size_t)row * n_groups;
        const __half2 c1024 = __halves2half2(__float2half(-1024.0f), __float2half(-1024.0f));
        for (int k16 = half_id * 32 + lane; k16 < k16_total; k16 += 64) {
            const int g = k16 >> 2;
            uint2 pk = __ldg(qw2 + k16);
            uint32_t hb16 = (uint32_t)__ldg(qh16 + k16);
            uint32_t hb0 = hb16 & 0xFFu, hb1 = (hb16 >> 8) & 0xFFu;
            float2 sz = __half22float2(__ldg(sz_row + g));
            uint4 xv0 = __ldg(x4 + k16 * 2 + 0);
            uint4 xv1 = __ldg(x4 + k16 * 2 + 1);
            const __half2* h0 = reinterpret_cast<const __half2*>(&xv0);
            const __half2* h1 = reinterpret_cast<const __half2*>(&xv1);
            __half2 q_dot2 = __float2half2_rn(0.0f);
            uint32_t ux = pk.x, uy = pk.y;
            #pragma unroll
            for (int p = 0; p < 4; ++p) {
                uint32_t u0 = lop3_mask_or_6400(ux) | ((hb0 & 1u) << 4) | ((hb0 & 16u) << 16);
                uint32_t u1 = lop3_mask_or_6400(uy) | ((hb1 & 1u) << 4) | ((hb1 & 16u) << 16);
                q_dot2 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u0), c1024), h0[p], q_dot2);
                q_dot2 = __hfma2(__hadd2(*reinterpret_cast<const __half2*>(&u1), c1024), h1[p], q_dot2);
                ux >>= 4; uy >>= 4; hb0 >>= 1; hb1 >>= 1;
            }
            float2 qdf = __half22float2(q_dot2);
            acc = fmaf(sz.x, qdf.x + qdf.y, acc);
            if ((lane & 3) == 0) acc = fmaf(sz.y, s_xsum[g], acc);
        }
        acc = warp_reduce_sum(acc);
    }
    if (lane == 0) s_part[warp_id] = acc;
    __syncthreads();
    if (half_id == 0 && lane == 0 && row < N) {
        float sum = s_part[local_row * 2] + s_part[local_row * 2 + 1];
        if (F32_OUT) reinterpret_cast<float*>(y_out)[row] = sum;
        else reinterpret_cast<__half*>(y_out)[row] = __float2half(sum);
    }
}

__global__ void k_embed_lookup_f16(
    const __half* __restrict__ embed_w,
    const int* __restrict__ d_tok,
    __half* __restrict__ out,
    int H
) {
    const int tok = *d_tok;
    const int h8 = H >> 3;
    const uint4* src = reinterpret_cast<const uint4*>(embed_w + (size_t)tok * H);
    uint4* dst = reinterpret_cast<uint4*>(out);
    for (int i = threadIdx.x; i < h8; i += blockDim.x) {
        dst[i] = __ldg(src + i);
    }
}

// ---------------------------------------------------------------------------
// 2. High-Bandwidth Fused NF4-G64 GEMV (SHFL LUT) & FP16 GEMV (sm_75, 4 warps/block)
// ---------------------------------------------------------------------------
__global__ void k_nf4_gemv_f16(
    const uint32_t* __restrict__ qweight,
    const __half* __restrict__ scales,
    const __half* __restrict__ x,
    __half* __restrict__ y,
    int N,
    int K
) {
    extern __shared__ __half s_x[];
    const int tid = threadIdx.x;
    const int warp_id = tid >> 5;
    const int lane = tid & 31;

    const int k8_total = K >> 3;
    const uint4* x4 = reinterpret_cast<const uint4*>(x);
    uint4* sx4 = reinterpret_cast<uint4*>(s_x);
    for (int i = tid; i < k8_total; i += 128) {
        sx4[i] = x4[i];
    }
    __syncthreads();

    const int row = blockIdx.x * 4 + warp_id;
    if (row >= N) return;

    const float my_lut = d_NF4_LUT[lane & 15];
    const uint32_t* qw_row = qweight + (size_t)row * k8_total;
    const __half* sc_row = scales + (size_t)row * (K >> 6);

    float acc = 0.0f;
    for (int k8 = lane; k8 < k8_total; k8 += 32) {
        uint32_t packed = qw_row[k8];
        float sc = __half2float(sc_row[k8 >> 3]);
        uint4 xv = sx4[k8];
        const __half2* xh2 = reinterpret_cast<const __half2*>(&xv);

        float grp = 0.0f;
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            float2 xf = __half22float2(xh2[p]);
            float w0 = __shfl_sync(0xffffffffu, my_lut, (packed >> (p * 8)) & 0xFu);
            float w1 = __shfl_sync(0xffffffffu, my_lut, (packed >> (p * 8 + 4)) & 0xFu);
            grp = fmaf(w0, xf.x, grp);
            grp = fmaf(w1, xf.y, grp);
        }
        acc = fmaf(sc, grp, acc);
    }

    acc = warp_reduce_sum(acc);
    if (lane == 0) {
        y[row] = __float2half(acc);
    }
}

template <bool F32_OUT>
__global__ void k_fp16_gemv_impl(
    const __half* __restrict__ W,
    const __half* __restrict__ x,
    void* __restrict__ y_out,
    int N,
    int K
) {
    extern __shared__ __half s_x[];
    const int tid = threadIdx.x;
    const int warp_id = tid >> 5;
    const int lane = tid & 31;

    const int k8_total = K >> 3;
    const uint4* x4 = reinterpret_cast<const uint4*>(x);
    uint4* sx4 = reinterpret_cast<uint4*>(s_x);
    for (int i = tid; i < k8_total; i += blockDim.x) {
        sx4[i] = __ldg(x4 + i);
    }
    __syncthreads();

    const int row = blockIdx.x * 4 + warp_id;
    if (row >= N) return;

    const uint4* w4 = reinterpret_cast<const uint4*>(W + (size_t)row * K);
    float acc = 0.0f;
    for (int k8 = lane; k8 < k8_total; k8 += 32) {
        uint4 wv = __ldg(w4 + k8);
        uint4 xv = sx4[k8];
        const __half2* wh2 = reinterpret_cast<const __half2*>(&wv);
        const __half2* xh2 = reinterpret_cast<const __half2*>(&xv);
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            float2 wf = __half22float2(wh2[p]);
            float2 xf = __half22float2(xh2[p]);
            acc = fmaf(wf.x, xf.x, acc);
            acc = fmaf(wf.y, xf.y, acc);
        }
    }

    acc = warp_reduce_sum(acc);
    if (lane == 0) {
        if (F32_OUT) reinterpret_cast<float*>(y_out)[row] = acc;
        else reinterpret_cast<__half*>(y_out)[row] = __float2half(acc);
    }
}

// ---------------------------------------------------------------------------
// 3. Sandwich RMSNorm, Fused RMSNorm+ResidualAdd, Fused SwiGLU
// ---------------------------------------------------------------------------
__global__ void k_rmsnorm_f16(
    const __half* __restrict__ x,
    const __half* __restrict__ w,
    __half* __restrict__ out,
    int H,
    float eps
) {
    __shared__ float s_sum[8];
    const int tid = threadIdx.x;
    const int lane = tid & 31;
    const int wid = tid >> 5;
    const int h8 = H >> 3;

    const uint4* x4 = reinterpret_cast<const uint4*>(x);
    float sum_sq = 0.0f;
    for (int i = tid; i < h8; i += blockDim.x) {
        uint4 xv = x4[i];
        const __half2* xh2 = reinterpret_cast<const __half2*>(&xv);
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            float2 xf = __half22float2(xh2[p]);
            sum_sq = fmaf(xf.x, xf.x, sum_sq);
            sum_sq = fmaf(xf.y, xf.y, sum_sq);
        }
    }
    sum_sq = warp_reduce_sum(sum_sq);
    if (lane == 0) s_sum[wid] = sum_sq;
    __syncthreads();

    float total = 0.0f;
    if (wid == 0) {
        total = (lane < 8) ? s_sum[lane] : 0.0f;
        total = warp_reduce_sum(total);
        if (lane == 0) s_sum[0] = rsqrtf(total / (float)H + eps);
    }
    __syncthreads();
    const float inv_rms = s_sum[0];

    const uint4* w4 = reinterpret_cast<const uint4*>(w);
    uint4* o4 = reinterpret_cast<uint4*>(out);
    for (int i = tid; i < h8; i += blockDim.x) {
        uint4 xv = x4[i];
        uint4 wv = w4[i];
        uint4 ov;
        const __half2* xh2 = reinterpret_cast<const __half2*>(&xv);
        const __half2* wh2 = reinterpret_cast<const __half2*>(&wv);
        __half2* oh2 = reinterpret_cast<__half2*>(&ov);
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            float2 xf = __half22float2(xh2[p]);
            float2 wf = __half22float2(wh2[p]);
            oh2[p] = __floats2half2_rn(xf.x * inv_rms * wf.x, xf.y * inv_rms * wf.y);
        }
        o4[i] = ov;
    }
}

__global__ void k_rmsnorm_add_f16(
    __half* __restrict__ res_inout,
    const __half* __restrict__ h,
    const __half* __restrict__ w,
    int H,
    float eps
) {
    __shared__ float s_sum[8];
    const int tid = threadIdx.x;
    const int lane = tid & 31;
    const int wid = tid >> 5;
    const int h8 = H >> 3;

    const uint4* h4 = reinterpret_cast<const uint4*>(h);
    float sum_sq = 0.0f;
    for (int i = tid; i < h8; i += blockDim.x) {
        uint4 hv = h4[i];
        const __half2* hh2 = reinterpret_cast<const __half2*>(&hv);
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            float2 hf = __half22float2(hh2[p]);
            sum_sq = fmaf(hf.x, hf.x, sum_sq);
            sum_sq = fmaf(hf.y, hf.y, sum_sq);
        }
    }
    sum_sq = warp_reduce_sum(sum_sq);
    if (lane == 0) s_sum[wid] = sum_sq;
    __syncthreads();

    if (wid == 0) {
        float total = (lane < 8) ? s_sum[lane] : 0.0f;
        total = warp_reduce_sum(total);
        if (lane == 0) s_sum[0] = rsqrtf(total / (float)H + eps);
    }
    __syncthreads();
    const float inv_rms = s_sum[0];

    const uint4* w4 = reinterpret_cast<const uint4*>(w);
    uint4* r4 = reinterpret_cast<uint4*>(res_inout);
    for (int i = tid; i < h8; i += blockDim.x) {
        uint4 hv = h4[i];
        uint4 wv = w4[i];
        uint4 rv = r4[i];
        uint4 ov;
        const __half2* hh2 = reinterpret_cast<const __half2*>(&hv);
        const __half2* wh2 = reinterpret_cast<const __half2*>(&wv);
        const __half2* rh2 = reinterpret_cast<const __half2*>(&rv);
        __half2* oh2 = reinterpret_cast<__half2*>(&ov);
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            float2 hf = __half22float2(hh2[p]);
            float2 wf = __half22float2(wh2[p]);
            float2 rf = __half22float2(rh2[p]);
            oh2[p] = __floats2half2_rn(rf.x + hf.x * inv_rms * wf.x, rf.y + hf.y * inv_rms * wf.y);
        }
        r4[i] = ov;
    }
}

// Fused Sandwich-Post-RMSNorm + ResidualAdd + Next-Pre-RMSNorm in 1 single kernel launch!
// For H=2048 (h8=256), each of the 256 threads keeps its updated residual in registers across both norms.
__global__ void k_rmsnorm_add_rmsnorm_f16(
    __half* __restrict__ res_inout,
    const __half* h,
    const __half* __restrict__ w_post,
    const __half* __restrict__ w_next,
    __half* out_next,
    int H,
    float eps
) {
    __shared__ float s_sum1[8];
    __shared__ float s_sum2[8];
    __shared__ float s_inv1;
    __shared__ float s_inv2;
    const int tid = threadIdx.x;
    const int lane = tid & 31;
    const int wid = tid >> 5;
    const int h8 = H >> 3;

    const uint4* h4 = reinterpret_cast<const uint4*>(h);
    float sum_sq_h = 0.0f;
    for (int i = tid; i < h8; i += blockDim.x) {
        uint4 hv = h4[i];
        const __half2* hh2 = reinterpret_cast<const __half2*>(&hv);
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            float2 hf = __half22float2(hh2[p]);
            sum_sq_h = fmaf(hf.x, hf.x, sum_sq_h);
            sum_sq_h = fmaf(hf.y, hf.y, sum_sq_h);
        }
    }
    sum_sq_h = warp_reduce_sum(sum_sq_h);
    if (lane == 0) s_sum1[wid] = sum_sq_h;
    __syncthreads();
    if (wid == 0) {
        float total = (lane < 8) ? s_sum1[lane] : 0.0f;
        total = warp_reduce_sum(total);
        if (lane == 0) s_inv1 = rsqrtf(total / (float)H + eps);
    }
    __syncthreads();
    const float inv_h = s_inv1;

    const uint4* wp4 = reinterpret_cast<const uint4*>(w_post);
    uint4* r4 = reinterpret_cast<uint4*>(res_inout);
    uint4 cached_r;
    float sum_sq_r = 0.0f;
    for (int i = tid; i < h8; i += blockDim.x) {
        uint4 hv = h4[i];
        uint4 wv = __ldg(wp4 + i);
        uint4 rv = r4[i];
        uint4 ov;
        const __half2* hh2 = reinterpret_cast<const __half2*>(&hv);
        const __half2* wh2 = reinterpret_cast<const __half2*>(&wv);
        const __half2* rh2 = reinterpret_cast<const __half2*>(&rv);
        __half2* oh2 = reinterpret_cast<__half2*>(&ov);
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            float2 hf = __half22float2(hh2[p]);
            float2 wf = __half22float2(wh2[p]);
            float2 rf = __half22float2(rh2[p]);
            __half2 n2 = __floats2half2_rn(rf.x + hf.x * inv_h * wf.x, rf.y + hf.y * inv_h * wf.y);
            oh2[p] = n2;
            float2 nf = __half22float2(n2);
            sum_sq_r = fmaf(nf.x, nf.x, sum_sq_r);
            sum_sq_r = fmaf(nf.y, nf.y, sum_sq_r);
        }
        r4[i] = ov;
        if (h8 <= 256) cached_r = ov;
    }
    sum_sq_r = warp_reduce_sum(sum_sq_r);
    if (lane == 0) s_sum2[wid] = sum_sq_r;
    __syncthreads();
    if (wid == 0) {
        float total = (lane < 8) ? s_sum2[lane] : 0.0f;
        total = warp_reduce_sum(total);
        if (lane == 0) s_inv2 = rsqrtf(total / (float)H + eps);
    }
    __syncthreads();
    const float inv_r = s_inv2;

    const uint4* wn4 = reinterpret_cast<const uint4*>(w_next);
    uint4* o4 = reinterpret_cast<uint4*>(out_next);
    for (int i = tid; i < h8; i += blockDim.x) {
        uint4 rv = (h8 <= 256) ? cached_r : r4[i];
        uint4 wv = __ldg(wn4 + i);
        uint4 ov;
        const __half2* rh2 = reinterpret_cast<const __half2*>(&rv);
        const __half2* wh2 = reinterpret_cast<const __half2*>(&wv);
        __half2* oh2 = reinterpret_cast<__half2*>(&ov);
        #pragma unroll
        for (int p = 0; p < 4; ++p) {
            float2 rf = __half22float2(rh2[p]);
            float2 wf = __half22float2(wh2[p]);
            oh2[p] = __floats2half2_rn(rf.x * inv_r * wf.x, rf.y * inv_r * wf.y);
        }
        o4[i] = ov;
    }
}

__global__ void k_swiglu_f16(
    const __half* __restrict__ gate_up,
    __half* __restrict__ out,
    int I
) {
    const int idx = (blockIdx.x * blockDim.x + threadIdx.x) * 2;
    if (idx + 1 >= I) return;
    __half2 g2 = __ldg(reinterpret_cast<const __half2*>(gate_up + idx));
    __half2 u2 = __ldg(reinterpret_cast<const __half2*>(gate_up + I + idx));
    float2 gf = __half22float2(g2);
    float2 uf = __half22float2(u2);
    float y0 = (gf.x / (1.0f + expf(-gf.x))) * uf.x;
    float y1 = (gf.y / (1.0f + expf(-gf.y))) * uf.y;
    *reinterpret_cast<__half2*>(out + idx) = __floats2half2_rn(y0, y1);
}

// ---------------------------------------------------------------------------
// 4. Fused RoPE + Single-Token KV Cache Append (INT8 or FP16)
// ---------------------------------------------------------------------------
__global__ void k_rope_kv_append_f16(
    __half* __restrict__ qkv,         // [q_dim + 2*kv_dim]: Q modified in-place with RoPE
    const __half* __restrict__ cos_table, // [max_pos, head_dim]
    const __half* __restrict__ sin_table, // [max_pos, head_dim]
    void* __restrict__ k_buf,         // [n_kv_heads, kv_cap, head_dim] (int8 or half)
    void* __restrict__ v_buf,         // [n_kv_heads, kv_cap, head_dim] (int8 or half)
    __half* __restrict__ k_scale,     // [n_kv_heads, kv_cap] (if kv_is_int8)
    __half* __restrict__ v_scale,     // [n_kv_heads, kv_cap] (if kv_is_int8)
    int n_heads,
    int n_kv_heads,
    int head_dim,
    int kv_cap,
    const int* __restrict__ d_pos,
    int kv_is_int8
) {
    const int h = blockIdx.x;
    const int d = threadIdx.x;
    const int half_d = head_dim >> 1; // 64 for Ouro
    if (h >= n_heads || d >= half_d) return;

    const int pos = *d_pos;
    const __half* cos_r = cos_table + (size_t)pos * head_dim;
    const __half* sin_r = sin_table + (size_t)pos * head_dim;

    const float c0 = __half2float(cos_r[d]);
    const float s0 = __half2float(sin_r[d]);
    const float c1 = __half2float(cos_r[d + half_d]);
    const float s1 = __half2float(sin_r[d + half_d]);

    // Rotate Q in-place.
    __half* q_ptr = qkv + h * head_dim;
    float q0 = __half2float(q_ptr[d]);
    float q1 = __half2float(q_ptr[d + half_d]);
    q_ptr[d] = __float2half(q0 * c0 - q1 * s0);
    q_ptr[d + half_d] = __float2half(q1 * c1 + q0 * s1);

    if (h >= n_kv_heads) return;

    const int q_dim = n_heads * head_dim;
    const int kv_dim = n_kv_heads * head_dim;
    const __half* k_in = qkv + q_dim + h * head_dim;
    const __half* v_in = qkv + q_dim + kv_dim + h * head_dim;

    float k0_raw = __half2float(k_in[d]);
    float k1_raw = __half2float(k_in[d + half_d]);
    float k0 = k0_raw * c0 - k1_raw * s0;
    float k1 = k1_raw * c1 + k0_raw * s1;
    float v0 = __half2float(v_in[d]);
    float v1 = __half2float(v_in[d + half_d]);

    const size_t slot_off = ((size_t)h * kv_cap + pos) * head_dim;
    if (!kv_is_int8) {
        __half* kb = reinterpret_cast<__half*>(k_buf) + slot_off;
        __half* vb = reinterpret_cast<__half*>(v_buf) + slot_off;
        kb[d] = __float2half(k0);
        kb[d + half_d] = __float2half(k1);
        vb[d] = __float2half(v0);
        vb[d + half_d] = __float2half(v1);
        return;
    }

    // Per-(head, token) symmetric INT8 quantization across all head_dim elements (2 warps = 64 threads).
    __shared__ float s_kmax[2], s_vmax[2];
    const int lane = d & 31;
    const int wid = d >> 5;
    float km = warp_allreduce_max(fmaxf(fabsf(k0), fabsf(k1)));
    float vm = warp_allreduce_max(fmaxf(fabsf(v0), fabsf(v1)));
    if (lane == 0) {
        s_kmax[wid] = km;
        s_vmax[wid] = vm;
    }
    __syncthreads();

    float k_amax = fmaxf(s_kmax[0], s_kmax[1]);
    float v_amax = fmaxf(s_vmax[0], s_vmax[1]);
    __half ks_h = __float2half(fmaxf(k_amax, 1e-6f) / 127.0f);
    __half vs_h = __float2half(fmaxf(v_amax, 1e-6f) / 127.0f);
    if (d == 0) {
        k_scale[(size_t)h * kv_cap + pos] = ks_h;
        v_scale[(size_t)h * kv_cap + pos] = vs_h;
    }
    float inv_ks = 1.0f / fmaxf(__half2float(ks_h), 1e-8f);
    float inv_vs = 1.0f / fmaxf(__half2float(vs_h), 1e-8f);

    int8_t* kb = reinterpret_cast<int8_t*>(k_buf) + slot_off;
    int8_t* vb = reinterpret_cast<int8_t*>(v_buf) + slot_off;
    kb[d] = (int8_t)fminf(127.0f, fmaxf(-127.0f, rintf(k0 * inv_ks)));
    kb[d + half_d] = (int8_t)fminf(127.0f, fmaxf(-127.0f, rintf(k1 * inv_ks)));
    vb[d] = (int8_t)fminf(127.0f, fmaxf(-127.0f, rintf(v0 * inv_vs)));
    vb[d + half_d] = (int8_t)fminf(127.0f, fmaxf(-127.0f, rintf(v1 * inv_vs)));
}

// ---------------------------------------------------------------------------
// 5. Fused Split-K FlashDecoding Attention (head_dim == 128, INT8 or FP16 KV)
// ---------------------------------------------------------------------------
__global__ void k_attn_decode_splitk_d128(
    const __half* __restrict__ q_all,    // [n_heads, 128]
    const void* __restrict__ k_buf,      // [n_kv_heads, kv_cap, 128]
    const void* __restrict__ v_buf,      // [n_kv_heads, kv_cap, 128]
    const __half* __restrict__ k_scale,  // [n_kv_heads, kv_cap]
    const __half* __restrict__ v_scale,  // [n_kv_heads, kv_cap]
    float* __restrict__ part_out,        // [n_heads, num_splits, 128]
    float* __restrict__ part_m,          // [n_heads, num_splits]
    float* __restrict__ part_l,          // [n_heads, num_splits]
    __half* __restrict__ direct_out,     // [n_heads, 128] used when num_splits == 1
    int n_heads,
    int n_kv_heads,
    int kv_cap,
    const int* __restrict__ d_pos,
    int num_splits,
    int kv_is_int8
) {
    const int h = blockIdx.x;
    const int split_id = blockIdx.y;
    const int tid = threadIdx.x;
    const int wid = tid >> 5;   // 0..3
    const int lane = tid & 31;  // 0..31 -> handles dims [lane*4 .. lane*4+3]

    const int seq_len = (*d_pos) + 1;
    const int kv_h = h / (n_heads / n_kv_heads);
    const int chunk = (seq_len + num_splits - 1) / num_splits;
    const int t_start = split_id * chunk;
    const int t_end = min(seq_len, t_start + chunk);

    // Fast exit for empty splits when seq_len < num_splits.
    if (t_start >= t_end) {
        if (num_splits > 1) {
            const size_t p_idx = (size_t)h * num_splits + split_id;
            if (tid == 0) {
                part_m[p_idx] = -1e30f;
                part_l[p_idx] = 0.0f;
            }
        }
        return;
    }

    // Load Q into registers pre-scaled by 1/sqrt(128).
    const float inv_sqrt_d = 0.08838834764831845f; // 1 / sqrt(128)
    const uint2 qv = *reinterpret_cast<const uint2*>(q_all + h * 128 + lane * 4);
    const __half2* qh2 = reinterpret_cast<const __half2*>(&qv);
    float2 q01 = __half22float2(qh2[0]);
    float2 q23 = __half22float2(qh2[1]);
    const float q0 = q01.x * inv_sqrt_d, q1 = q01.y * inv_sqrt_d;
    const float q2 = q23.x * inv_sqrt_d, q3 = q23.y * inv_sqrt_d;

    float m_val = -1e30f;
    float l_val = 0.0f;
    float acc0 = 0.0f, acc1 = 0.0f, acc2 = 0.0f, acc3 = 0.0f;

    const size_t head_base = (size_t)kv_h * kv_cap;
    if (kv_is_int8) {
        const int8_t* kb = reinterpret_cast<const int8_t*>(k_buf) + head_base * 128;
        const int8_t* vb = reinterpret_cast<const int8_t*>(v_buf) + head_base * 128;
        const __half* ks_p = k_scale + head_base;
        const __half* vs_p = v_scale + head_base;

        for (int t = t_start + wid; t < t_end; t += 4) {
            int32_t k4 = __ldg(reinterpret_cast<const int32_t*>(kb + (size_t)t * 128 + lane * 4));
            float k0 = (float)(int8_t)(k4 & 0xFF);
            float k1 = (float)(int8_t)((k4 >> 8) & 0xFF);
            float k2 = (float)(int8_t)((k4 >> 16) & 0xFF);
            float k3 = (float)(int8_t)((k4 >> 24) & 0xFF);
            float dot = q0 * k0 + q1 * k1 + q2 * k2 + q3 * k3;
            dot = warp_reduce_sum(dot);
            dot = __shfl_sync(0xffffffffu, dot, 0) * __half2float(__ldg(ks_p + t));

            float m_new = fmaxf(m_val, dot);
            float alpha = expf(m_val - m_new);
            float beta = expf(dot - m_new);
            l_val = l_val * alpha + beta;
            m_val = m_new;

            int32_t v4 = __ldg(reinterpret_cast<const int32_t*>(vb + (size_t)t * 128 + lane * 4));
            float bvs = beta * __half2float(__ldg(vs_p + t));
            acc0 = fmaf(bvs, (float)(int8_t)(v4 & 0xFF), acc0 * alpha);
            acc1 = fmaf(bvs, (float)(int8_t)((v4 >> 8) & 0xFF), acc1 * alpha);
            acc2 = fmaf(bvs, (float)(int8_t)((v4 >> 16) & 0xFF), acc2 * alpha);
            acc3 = fmaf(bvs, (float)(int8_t)((v4 >> 24) & 0xFF), acc3 * alpha);
        }
    } else {
        const __half* kb = reinterpret_cast<const __half*>(k_buf) + head_base * 128;
        const __half* vb = reinterpret_cast<const __half*>(v_buf) + head_base * 128;
        for (int t = t_start + wid; t < t_end; t += 4) {
            uint2 k4 = __ldg(reinterpret_cast<const uint2*>(kb + (size_t)t * 128 + lane * 4));
            const __half2* kh2 = reinterpret_cast<const __half2*>(&k4);
            float2 k01 = __half22float2(kh2[0]);
            float2 k23 = __half22float2(kh2[1]);
            float dot = q0 * k01.x + q1 * k01.y + q2 * k23.x + q3 * k23.y;
            dot = warp_reduce_sum(dot);
            dot = __shfl_sync(0xffffffffu, dot, 0);

            float m_new = fmaxf(m_val, dot);
            float alpha = expf(m_val - m_new);
            float beta = expf(dot - m_new);
            l_val = l_val * alpha + beta;
            m_val = m_new;

            uint2 v4 = __ldg(reinterpret_cast<const uint2*>(vb + (size_t)t * 128 + lane * 4));
            const __half2* vh2 = reinterpret_cast<const __half2*>(&v4);
            float2 v01 = __half22float2(vh2[0]);
            float2 v23 = __half22float2(vh2[1]);
            acc0 = fmaf(beta, v01.x, acc0 * alpha);
            acc1 = fmaf(beta, v01.y, acc1 * alpha);
            acc2 = fmaf(beta, v23.x, acc2 * alpha);
            acc3 = fmaf(beta, v23.y, acc3 * alpha);
        }
    }

    // Reduce across the 4 warps in this block via shared memory.
    __shared__ float s_m[4];
    __shared__ float s_l[4];
    __shared__ float s_acc[4][128];
    if (lane == 0) {
        s_m[wid] = m_val;
        s_l[wid] = l_val;
    }
    s_acc[wid][lane * 4 + 0] = acc0;
    s_acc[wid][lane * 4 + 1] = acc1;
    s_acc[wid][lane * 4 + 2] = acc2;
    s_acc[wid][lane * 4 + 3] = acc3;
    __syncthreads();

    if (wid == 0) {
        float mb = fmaxf(fmaxf(s_m[0], s_m[1]), fmaxf(s_m[2], s_m[3]));
        float lb = 0.0f;
        float o0 = 0.0f, o1 = 0.0f, o2 = 0.0f, o3 = 0.0f;
        #pragma unroll
        for (int w = 0; w < 4; ++w) {
            if (s_l[w] > 0.0f) {
                float r = expf(s_m[w] - mb);
                lb += s_l[w] * r;
                o0 = fmaf(s_acc[w][lane * 4 + 0], r, o0);
                o1 = fmaf(s_acc[w][lane * 4 + 1], r, o1);
                o2 = fmaf(s_acc[w][lane * 4 + 2], r, o2);
                o3 = fmaf(s_acc[w][lane * 4 + 3], r, o3);
            }
        }
        if (num_splits == 1) {
            float inv_l = (lb > 0.0f) ? (1.0f / lb) : 0.0f;
            __half2 out01 = __floats2half2_rn(o0 * inv_l, o1 * inv_l);
            __half2 out23 = __floats2half2_rn(o2 * inv_l, o3 * inv_l);
            __half* dst = direct_out + h * 128 + lane * 4;
            reinterpret_cast<__half2*>(dst)[0] = out01;
            reinterpret_cast<__half2*>(dst)[1] = out23;
        } else {
            const size_t p_idx = (size_t)h * num_splits + split_id;
            if (lane == 0) {
                part_m[p_idx] = mb;
                part_l[p_idx] = lb;
            }
            float* dst = part_out + p_idx * 128 + lane * 4;
            dst[0] = o0; dst[1] = o1; dst[2] = o2; dst[3] = o3;
        }
    }
}

__global__ void k_attn_combine_d128(
    const float* __restrict__ part_out, // [n_heads, num_splits, 128]
    const float* __restrict__ part_m,   // [n_heads, num_splits]
    const float* __restrict__ part_l,   // [n_heads, num_splits]
    __half* __restrict__ out,           // [n_heads, 128]
    int num_splits
) {
    const int h = blockIdx.x;
    const int d = threadIdx.x; // 0..127
    const float* pm = part_m + (size_t)h * num_splits;
    const float* pl = part_l + (size_t)h * num_splits;
    const float* po = part_out + (size_t)h * num_splits * 128;

    float m_max = -1e30f;
    for (int s = 0; s < num_splits; ++s) {
        if (pl[s] > 0.0f) m_max = fmaxf(m_max, pm[s]);
    }
    float l_sum = 0.0f;
    float acc = 0.0f;
    for (int s = 0; s < num_splits; ++s) {
        if (pl[s] > 0.0f) {
            float r = expf(pm[s] - m_max);
            l_sum += pl[s] * r;
            acc = fmaf(po[(size_t)s * 128 + d], r, acc);
        }
    }
    float inv_l = (l_sum > 0.0f) ? (1.0f / l_sum) : 0.0f;
    out[h * 128 + d] = __float2half(acc * inv_l);
}

// ---------------------------------------------------------------------------
// 6. C-API Layer Struct & Single-Call GPU Layer Loop
// ---------------------------------------------------------------------------
struct OuroGpuLayerDesc {
    const void* qkv_w;       // uint32* (nf4/w4/w5 lo4) or __half* (fp16)
    const void* qkv_s;       // scales / scale_zero
    const void* qkv_h;       // hi1 bitplane if w5g64 else NULL
    const void* o_w;
    const void* o_s;
    const void* o_h;
    const void* gu_w;
    const void* gu_s;
    const void* gu_h;
    const void* dn_w;
    const void* dn_s;
    const void* dn_h;
    const __half* in_norm1;
    const __half* in_norm2;
    const __half* post_norm1;
    const __half* post_norm2;
    void* k_buf;
    void* v_buf;
    __half* k_scale;
    __half* v_scale;
    int kv_cap;
    int weight_mode;         // 0 = FP16, 1 = NF4-G64, 2 = W4G64, 3 = W5G64
    int kv_is_int8;
    int kv_on_gpu;
};

// weight_mode: 0 = FP16, 1 = NF4-G64 (SHFL LUT), 2 = W4G64 asymmetric, 3 = W5G64 asymmetric 5-bit
template <bool F32_OUT>
static inline void launch_linear_decode_t(
    const void* w,
    const void* s,
    const void* h,
    int weight_mode,
    const __half* x,
    void* y,
    int N,
    int K,
    cudaStream_t stream
) {
    if (weight_mode == 3) {
        if (N >= 10000 && K <= 8192) {
            k_w5g64_gemv_2row_v8<8, F32_OUT><<<(N + 15) >> 4, 256, 0, stream>>>(
                reinterpret_cast<const uint32_t*>(w), reinterpret_cast<const uint32_t*>(h), reinterpret_cast<const __half2*>(s), x, y, N, K
            );
        } else {
            k_w5g64_gemv_1row_v8<8, F32_OUT><<<(N + 7) >> 3, 256, 0, stream>>>(
                reinterpret_cast<const uint32_t*>(w), reinterpret_cast<const uint32_t*>(h), reinterpret_cast<const __half2*>(s), x, y, N, K
            );
        }
    } else if (weight_mode == 2) {
        if (N >= 10000 && K <= 8192) {
            k_w4g64_gemv_2row_v8<8, F32_OUT><<<(N + 15) >> 4, 256, 0, stream>>>(
                reinterpret_cast<const uint32_t*>(w), reinterpret_cast<const __half2*>(s), x, y, N, K
            );
        } else {
            k_w4g64_gemv_1row_v8<8, F32_OUT><<<(N + 7) >> 3, 256, 0, stream>>>(
                reinterpret_cast<const uint32_t*>(w), reinterpret_cast<const __half2*>(s), x, y, N, K
            );
        }
    } else if (weight_mode == 1) {
        const int grid = (N + 3) >> 2;
        const size_t shmem = (size_t)K * sizeof(__half);
        k_nf4_gemv_f16<<<grid, 128, shmem, stream>>>(
            reinterpret_cast<const uint32_t*>(w), reinterpret_cast<const __half*>(s), x, reinterpret_cast<__half*>(y), N, K
        );
    } else {
        const int grid = (N + 3) >> 2;
        const size_t shmem = (size_t)K * sizeof(__half);
        k_fp16_gemv_impl<F32_OUT><<<grid, 128, shmem, stream>>>(
            reinterpret_cast<const __half*>(w), x, y, N, K
        );
    }
}

static inline void launch_linear_decode(
    const void* w,
    const void* s,
    const void* h,
    int weight_mode,
    const __half* x,
    __half* y,
    int N,
    int K,
    cudaStream_t stream
) {
    launch_linear_decode_t<false>(w, s, h, weight_mode, x, y, N, K, stream);
}

// ---------------------------------------------------------------------------
// Exported C ABI
// ---------------------------------------------------------------------------
OURO_EXPORT int ouro_cuda_version() {
    return 7509;
}

OURO_EXPORT int ouro_embed_lookup_f16(
    const void* embed_w_fp16,
    const void* d_tok_i32,
    void* out_fp16,
    int H,
    void* stream_ptr
) {
    if ((H & 7) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    k_embed_lookup_f16<<<1, 128, 0, stream>>>(
        reinterpret_cast<const __half*>(embed_w_fp16),
        reinterpret_cast<const int*>(d_tok_i32),
        reinterpret_cast<__half*>(out_fp16),
        H
    );
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_w5g64_gemv_f32(
    const void* q_lo4_u32,
    const void* q_hi1_u32,
    const void* scale_zero_h2,
    const void* x_fp16,
    void* y_f32,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0 || K > 8192) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    launch_linear_decode_t<true>(q_lo4_u32, scale_zero_h2, q_hi1_u32, 3,
                                 reinterpret_cast<const __half*>(x_fp16), y_f32, N, K, stream);
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_w4g64_gemv_f32(
    const void* qweight_u32,
    const void* scale_zero_h2,
    const void* x_fp16,
    void* y_f32,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0 || K > 8192) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    launch_linear_decode_t<true>(qweight_u32, scale_zero_h2, NULL, 2,
                                 reinterpret_cast<const __half*>(x_fp16), y_f32, N, K, stream);
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_quantize_w5g64_f16(
    const void* W_fp16,
    void* q_lo4_u32,
    void* q_hi1_u32,
    void* scale_zero_h2,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    const int total_groups = N * (K >> 6);
    const int grid = (total_groups + 3) >> 2;
    k_quantize_w5g64_f16<<<grid, 128, 0, stream>>>(
        reinterpret_cast<const __half*>(W_fp16),
        reinterpret_cast<uint32_t*>(q_lo4_u32),
        reinterpret_cast<uint32_t*>(q_hi1_u32),
        reinterpret_cast<__half2*>(scale_zero_h2),
        N, K
    );
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_dequant_w5g64_f16(
    const void* q_lo4_u32,
    const void* q_hi1_u32,
    const void* scale_zero_h2,
    void* out_fp16,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    const size_t total = (size_t)N * (K >> 3);
    const int grid = (int)((total + 255) >> 8);
    k_dequant_w5g64_f16<<<grid, 256, 0, stream>>>(
        reinterpret_cast<const uint32_t*>(q_lo4_u32),
        reinterpret_cast<const uint32_t*>(q_hi1_u32),
        reinterpret_cast<const __half2*>(scale_zero_h2),
        reinterpret_cast<__half*>(out_fp16),
        N, K
    );
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_w5g64_gemv_f16(
    const void* q_lo4_u32,
    const void* q_hi1_u32,
    const void* scale_zero_h2,
    const void* x_fp16,
    void* y_fp16,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    launch_linear_decode(q_lo4_u32, scale_zero_h2, q_hi1_u32, 3,
                         reinterpret_cast<const __half*>(x_fp16), reinterpret_cast<__half*>(y_fp16), N, K, stream);
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_quantize_w4g64_f16(
    const void* W_fp16,
    void* qweight_u32,
    void* scale_zero_h2,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    const int total_groups = N * (K >> 6);
    const int grid = (total_groups + 3) >> 2;
    k_quantize_w4g64_f16<<<grid, 128, 0, stream>>>(
        reinterpret_cast<const __half*>(W_fp16),
        reinterpret_cast<uint32_t*>(qweight_u32),
        reinterpret_cast<__half2*>(scale_zero_h2),
        N, K
    );
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_dequant_w4g64_f16(
    const void* qweight_u32,
    const void* scale_zero_h2,
    void* out_fp16,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    const size_t total = (size_t)N * (K >> 3);
    const int grid = (int)((total + 255) >> 8);
    k_dequant_w4g64_f16<<<grid, 256, 0, stream>>>(
        reinterpret_cast<const uint32_t*>(qweight_u32),
        reinterpret_cast<const __half2*>(scale_zero_h2),
        reinterpret_cast<__half*>(out_fp16),
        N, K
    );
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_w4g64_gemv_f16(
    const void* qweight_u32,
    const void* scale_zero_h2,
    const void* x_fp16,
    void* y_fp16,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    launch_linear_decode(qweight_u32, scale_zero_h2, NULL, 2,
                         reinterpret_cast<const __half*>(x_fp16), reinterpret_cast<__half*>(y_fp16), N, K, stream);
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_quantize_nf4_g64_f16(
    const void* W_fp16,
    void* qweight_u32,
    void* scales_fp16,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    const int total_groups = N * (K >> 6);
    const int grid = (total_groups + 3) >> 2;
    k_quantize_nf4_g64_f16<<<grid, 128, 0, stream>>>(
        reinterpret_cast<const __half*>(W_fp16),
        reinterpret_cast<uint32_t*>(qweight_u32),
        reinterpret_cast<__half*>(scales_fp16),
        N, K
    );
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_dequant_nf4_g64_f16(
    const void* qweight_u32,
    const void* scales_fp16,
    void* out_fp16,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    const size_t total = (size_t)N * (K >> 3);
    const int grid = (int)((total + 255) >> 8);
    k_dequant_nf4_g64_f16<<<grid, 256, 0, stream>>>(
        reinterpret_cast<const uint32_t*>(qweight_u32),
        reinterpret_cast<const __half*>(scales_fp16),
        reinterpret_cast<__half*>(out_fp16),
        N, K
    );
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_nf4_gemv_f16(
    const void* qweight_u32,
    const void* scales_fp16,
    const void* x_fp16,
    void* y_fp16,
    int N,
    int K,
    void* stream_ptr
) {
    if ((K & 63) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    launch_linear_decode(qweight_u32, scales_fp16, NULL, 1,
                         reinterpret_cast<const __half*>(x_fp16), reinterpret_cast<__half*>(y_fp16), N, K, stream);
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_fp16_gemv(
    const void* W_fp16,
    const void* x_fp16,
    void* y_out,
    int N,
    int K,
    int f32_out,
    void* stream_ptr
) {
    if ((K & 7) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    const int grid = (N + 3) >> 2;
    const size_t shmem = (size_t)K * sizeof(__half);
    if (f32_out) {
        k_fp16_gemv_impl<true><<<grid, 128, shmem, stream>>>(
            reinterpret_cast<const __half*>(W_fp16),
            reinterpret_cast<const __half*>(x_fp16),
            y_out, N, K
        );
    } else {
        k_fp16_gemv_impl<false><<<grid, 128, shmem, stream>>>(
            reinterpret_cast<const __half*>(W_fp16),
            reinterpret_cast<const __half*>(x_fp16),
            y_out, N, K
        );
    }
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_rmsnorm_f16(
    const void* x_fp16,
    const void* w_fp16,
    void* out_fp16,
    int H,
    float eps,
    void* stream_ptr
) {
    if ((H & 7) != 0) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    k_rmsnorm_f16<<<1, 256, 0, stream>>>(
        reinterpret_cast<const __half*>(x_fp16),
        reinterpret_cast<const __half*>(w_fp16),
        reinterpret_cast<__half*>(out_fp16),
        H, eps
    );
    return (int)cudaGetLastError();
}

OURO_EXPORT int ouro_run_gpu_layers_decode(
    void* hidden_fp16,        // [H] modified in-place
    const void* layers_ptr,   // array of OuroGpuLayerDesc[num_layers]
    int num_layers,
    const void* cos_table_fp16, // [max_pos, head_dim]
    const void* sin_table_fp16, // [max_pos, head_dim]
    void* scratch_h_fp16,     // [H]
    void* scratch_qkv_fp16,   // [q_dim + 2*kv_dim]
    void* scratch_attn_fp16,  // [q_dim]
    void* scratch_gu_fp16,    // [2*I]
    void* scratch_act_fp16,   // [I]
    void* scratch_part_out,   // [n_heads * 16 * 128] float32
    void* scratch_part_m,     // [n_heads * 16] float32
    void* scratch_part_l,     // [n_heads * 16] float32
    int H,
    int I,
    int n_heads,
    int n_kv_heads,
    int head_dim,
    const void* d_pos_i32,    // 1x int32 on device (graph-capture compatible!)
    int num_splits,           // 1..16 (fixed e.g. 8 for CUDA Graph capture)
    float eps,
    void* stream_ptr
) {
    if (head_dim != 128 || (H & 63) != 0 || (I & 63) != 0 || num_splits < 1 || num_splits > 16) return -1;
    cudaStream_t stream = reinterpret_cast<cudaStream_t>(stream_ptr);
    const OuroGpuLayerDesc* layers = reinterpret_cast<const OuroGpuLayerDesc*>(layers_ptr);

    __half* hidden = reinterpret_cast<__half*>(hidden_fp16);
    const __half* cos_tbl = reinterpret_cast<const __half*>(cos_table_fp16);
    const __half* sin_tbl = reinterpret_cast<const __half*>(sin_table_fp16);
    __half* buf_h = reinterpret_cast<__half*>(scratch_h_fp16);
    __half* buf_qkv = reinterpret_cast<__half*>(scratch_qkv_fp16);
    __half* buf_attn = reinterpret_cast<__half*>(scratch_attn_fp16);
    __half* buf_gu = reinterpret_cast<__half*>(scratch_gu_fp16);
    __half* buf_act = reinterpret_cast<__half*>(scratch_act_fp16);
    float* p_out = reinterpret_cast<float*>(scratch_part_out);
    float* p_m = reinterpret_cast<float*>(scratch_part_m);
    float* p_l = reinterpret_cast<float*>(scratch_part_l);
    const int* d_pos = reinterpret_cast<const int*>(d_pos_i32);

    const int q_dim = n_heads * head_dim;
    const int qkv_dim = q_dim + 2 * n_kv_heads * head_dim;

    if (num_layers > 0) {
        if (!layers[0].kv_on_gpu) return -2;
        k_rmsnorm_f16<<<1, 256, 0, stream>>>(hidden, layers[0].in_norm1, buf_h, H, eps);
    }

    for (int i = 0; i < num_layers; ++i) {
        const OuroGpuLayerDesc& L = layers[i];
        if (!L.kv_on_gpu) return -2;

        // 1. QKV GEMV (buf_h already holds RMSNorm(hidden, L.in_norm1))
        launch_linear_decode(L.qkv_w, L.qkv_s, L.qkv_h, L.weight_mode, buf_h, buf_qkv, qkv_dim, H, stream);

        // 2. Fused RoPE + KV Cache Append
        k_rope_kv_append_f16<<<n_heads, 64, 0, stream>>>(
            buf_qkv, cos_tbl, sin_tbl, L.k_buf, L.v_buf, L.k_scale, L.v_scale,
            n_heads, n_kv_heads, head_dim, L.kv_cap, d_pos, L.kv_is_int8
        );

        // 3. Fused Split-K FlashDecoding Attention (direct INT8 or FP16 KV)
        dim3 attn_grid(n_heads, num_splits);
        k_attn_decode_splitk_d128<<<attn_grid, 128, 0, stream>>>(
            buf_qkv, L.k_buf, L.v_buf, L.k_scale, L.v_scale,
            p_out, p_m, p_l, buf_attn,
            n_heads, n_kv_heads, L.kv_cap, d_pos, num_splits, L.kv_is_int8
        );
        if (num_splits > 1) {
            k_attn_combine_d128<<<n_heads, 128, 0, stream>>>(p_out, p_m, p_l, buf_attn, num_splits);
        }

        // 4. O-Proj GEMV + FUSED Sandwich Post-Attn Norm2 + ResidualAdd + Pre-MLP Norm1!
        launch_linear_decode(L.o_w, L.o_s, L.o_h, L.weight_mode, buf_attn, buf_h, H, q_dim, stream);
        k_rmsnorm_add_rmsnorm_f16<<<1, 256, 0, stream>>>(hidden, buf_h, L.in_norm2, L.post_norm1, buf_h, H, eps);

        // 5. GateUp GEMV + SwiGLU + Down GEMV + FUSED Post-MLP Norm2 + ResidualAdd (+ Next Layer Pre-Attn Norm1!)
        launch_linear_decode(L.gu_w, L.gu_s, L.gu_h, L.weight_mode, buf_h, buf_gu, 2 * I, H, stream);
        k_swiglu_f16<<<((I >> 1) + 255) >> 8, 256, 0, stream>>>(buf_gu, buf_act, I);
        launch_linear_decode(L.dn_w, L.dn_s, L.dn_h, L.weight_mode, buf_act, buf_h, H, I, stream);
        if (i + 1 < num_layers) {
            k_rmsnorm_add_rmsnorm_f16<<<1, 256, 0, stream>>>(hidden, buf_h, L.post_norm2, layers[i + 1].in_norm1, buf_h, H, eps);
        } else {
            k_rmsnorm_add_f16<<<1, 256, 0, stream>>>(hidden, buf_h, L.post_norm2, H, eps);
        }
    }

    return (int)cudaGetLastError();
}

// ---------------------------------------------------------------------------
// 7. Fast 4-Row Blocked OpenMP + AVX2 + F16C + FMA3 CPU FP16 GEMV
// Reuses L1-resident FP32 activation vector across 4 rows simultaneously.
// ---------------------------------------------------------------------------
static inline uint16_t hsum256_to_f16(__m256 sum) {
    __m128 hi = _mm256_extractf128_ps(sum, 1);
    __m128 lo = _mm256_castps256_ps128(sum);
    __m128 s4 = _mm_add_ps(lo, hi);
    s4 = _mm_hadd_ps(s4, s4);
    s4 = _mm_hadd_ps(s4, s4);
    __m128i rh = _mm_cvtps_ph(s4, _MM_FROUND_TO_NEAREST_INT);
    return (uint16_t)_mm_extract_epi16(rh, 0);
}

OURO_EXPORT int ouro_cpu_fp16_gemv(
    const uint16_t* W,
    const uint16_t* x,
    uint16_t* y,
    int N,
    int K
) {
    if ((K & 15) != 0) return -1;
    float x_stack[12288];
    float* xf = (K <= 12288) ? x_stack : new float[K];
    for (int k = 0; k < K; k += 8) {
        __m128i xh = _mm_loadu_si128(reinterpret_cast<const __m128i*>(x + k));
        _mm256_storeu_ps(xf + k, _mm256_cvtph_ps(xh));
    }

    const int n2 = N & ~1;
    #pragma omp parallel for schedule(static)
    for (int row = 0; row < n2; row += 2) {
        const uint16_t* w0 = W + (size_t)(row + 0) * K;
        const uint16_t* w1 = W + (size_t)(row + 1) * K;
        __m256 a0 = _mm256_setzero_ps(), b0 = _mm256_setzero_ps();
        __m256 a1 = _mm256_setzero_ps(), b1 = _mm256_setzero_ps();
        for (int k = 0; k < K; k += 16) {
            __m256 xv0 = _mm256_loadu_ps(xf + k);
            __m256 xv1 = _mm256_loadu_ps(xf + k + 8);
            a0 = _mm256_fmadd_ps(_mm256_cvtph_ps(_mm_loadu_si128(reinterpret_cast<const __m128i*>(w0 + k))), xv0, a0);
            b0 = _mm256_fmadd_ps(_mm256_cvtph_ps(_mm_loadu_si128(reinterpret_cast<const __m128i*>(w0 + k + 8))), xv1, b0);
            a1 = _mm256_fmadd_ps(_mm256_cvtph_ps(_mm_loadu_si128(reinterpret_cast<const __m128i*>(w1 + k))), xv0, a1);
            b1 = _mm256_fmadd_ps(_mm256_cvtph_ps(_mm_loadu_si128(reinterpret_cast<const __m128i*>(w1 + k + 8))), xv1, b1);
        }
        y[row + 0] = hsum256_to_f16(_mm256_add_ps(a0, b0));
        y[row + 1] = hsum256_to_f16(_mm256_add_ps(a1, b1));
    }
    if (n2 < N) {
        const uint16_t* wrow = W + (size_t)n2 * K;
        __m256 acc0 = _mm256_setzero_ps(), acc1 = _mm256_setzero_ps();
        for (int k = 0; k < K; k += 16) {
            acc0 = _mm256_fmadd_ps(_mm256_cvtph_ps(_mm_loadu_si128(reinterpret_cast<const __m128i*>(wrow + k))), _mm256_loadu_ps(xf + k), acc0);
            acc1 = _mm256_fmadd_ps(_mm256_cvtph_ps(_mm_loadu_si128(reinterpret_cast<const __m128i*>(wrow + k + 8))), _mm256_loadu_ps(xf + k + 8), acc1);
        }
        y[n2] = hsum256_to_f16(_mm256_add_ps(acc0, acc1));
    }

    if (xf != x_stack) delete[] xf;
    return 0;
}
