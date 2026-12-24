#include "scaler.h"
#include "frame.h"

namespace ffmpeg {

thread_local Napi::FunctionReference Scaler::constructor;

Napi::Object Scaler::Init(Napi::Env env, Napi::Object exports) {
  Napi::HandleScope scope(env);

  Napi::Function func = DefineClass(env, "Scaler", {
    InstanceMethod<&Scaler::ProcessAsync>("process"),
    InstanceMethod<&Scaler::Process>("processSync"),
    InstanceMethod<&Scaler::Close>("close"),
  });

  constructor = Napi::Persistent(func);
  constructor.SuppressDestruct();

  exports.Set("Scaler", func);
  return exports;
}

Scaler::Scaler(const Napi::CallbackInfo& info) : Napi::ObjectWrap<Scaler>(info), flags_(SWS_BILINEAR) {
  if (info.Length() >= 1 && info[0].IsNumber()) {
    flags_ = info[0].As<Napi::Number>().Int32Value();
  }
}

Scaler::~Scaler() {
  CleanupFrames();
  CleanupSwsContexts();
}

static AVPixelFormat ParseOutputFormat(const std::string& s, AVPixelFormat fallback) {
  if (s == "rgb") return AV_PIX_FMT_RGB24;
  if (s == "rgba") return AV_PIX_FMT_RGBA;
  if (s == "gray") return AV_PIX_FMT_GRAY8;
  if (s == "nv12") return AV_PIX_FMT_NV12;
  if (s == "yuv420p") return AV_PIX_FMT_YUV420P;
  return fallback;
}

// x86 sws runs slower on unaligned planes or rows (yuv2yuvX drops to SSE2) and its
// rgba writers need padded rows (at a packed stride yuv2rgb skips a row's last
// pixels when the width is no multiple of 8): those keep the staging frame
static bool PackedLayoutAligned(uint8_t* dst, AVPixelFormat fmt, int width, int height) {
  if (width % 16 != 0) {
    return false;
  }
  uint8_t* planes[4];
  int linesizes[4];
  if (av_image_fill_arrays(planes, linesizes, dst, fmt, width, height, 1) < 0) {
    return false;
  }
  for (int i = 0; i < 4; i++) {
    if (planes[i] && ((reinterpret_cast<uintptr_t>(planes[i]) | static_cast<uintptr_t>(linesizes[i])) & 15) != 0) {
      return false;
    }
  }
  return true;
}

// on x86 sws converts unscaled yuv420p to rgb24 with SIMD, everything else takes
// the generic path at about twice the cost. ARM gains nothing, odd sizes have
// no SIMD path and sws keeps the full chroma width for them. The SIMD converter
// needs at least 16 pixels per row
static bool NeedsPlanarStep(AVPixelFormat src_fmt, AVPixelFormat dst_fmt, bool scales, int dst_w, int dst_h) {
#if defined(__x86_64__) || defined(_M_X64) || defined(__i386__) || defined(_M_IX86)
  const AVPixFmtDescriptor* from = av_pix_fmt_desc_get(src_fmt);
  if (dst_fmt != AV_PIX_FMT_RGB24 || dst_w < 16 || dst_w % 2 != 0 || dst_h % 2 != 0 || !from) {
    return false;
  }
  // 4:2:0 only, others would lose chroma
  if ((from->flags & AV_PIX_FMT_FLAG_RGB) || from->nb_components < 3 || from->log2_chroma_w != 1 || from->log2_chroma_h != 1) {
    return false;
  }
  return scales || (src_fmt != AV_PIX_FMT_YUV420P && src_fmt != AV_PIX_FMT_YUVJ420P);
#else
  return false;
#endif
}

bool Scaler::PrepareJob(Napi::Env env, const Napi::CallbackInfo& info, ScaleJob& job, Napi::Buffer<uint8_t>& dst) {
  // runs on the JS thread before this job registers itself, so idle means no
  // Execute() can still touch a retired frame/context
  DrainRetired();

  if (info.Length() < 2 || !info[0].IsObject() || !info[1].IsObject()) {
    Napi::TypeError::New(env, "Expected (frame, options)").ThrowAsJavaScriptException();
    return false;
  }

  Frame* srcWrap = Napi::ObjectWrap<Frame>::Unwrap(info[0].As<Napi::Object>());
  AVFrame* src = srcWrap ? srcWrap->Get() : nullptr;
  if (!src || !src->data[0] || src->width <= 0 || src->height <= 0) {
    Napi::TypeError::New(env, "Invalid source frame (must be a software frame with data; hardware frames must be downloaded first)").ThrowAsJavaScriptException();
    return false;
  }

  Napi::Object options = info[1].As<Napi::Object>();

  // Crop (optional)
  int cropX = 0, cropY = 0, cropW = src->width, cropH = src->height;
  bool hasCrop = false;
  if (options.Has("crop") && options.Get("crop").IsObject()) {
    Napi::Object crop = options.Get("crop").As<Napi::Object>();
    if (crop.Has("x")) cropX = crop.Get("x").As<Napi::Number>().Int32Value();
    if (crop.Has("y")) cropY = crop.Get("y").As<Napi::Number>().Int32Value();
    if (crop.Has("width")) cropW = crop.Get("width").As<Napi::Number>().Int32Value();
    if (crop.Has("height")) cropH = crop.Get("height").As<Napi::Number>().Int32Value();
    hasCrop = (cropX != 0 || cropY != 0 || cropW != src->width || cropH != src->height);
  }

  if (cropX < 0 || cropY < 0 || cropW <= 0 || cropH <= 0 || cropX + cropW > src->width || cropY + cropH > src->height) {
    Napi::TypeError::New(env, "Invalid crop region").ThrowAsJavaScriptException();
    return false;
  }

  // Apply crop on a cheap ref of the source
  AVFrame* effective = src;
  AVFrame* cropped = nullptr;
  if (hasCrop) {
    cropped = av_frame_alloc();
    if (!cropped || av_frame_ref(cropped, src) < 0) {
      if (cropped) av_frame_free(&cropped);
      Napi::Error::New(env, "Failed to reference frame for cropping").ThrowAsJavaScriptException();
      return false;
    }
    cropped->crop_left = cropX;
    cropped->crop_top = cropY;
    cropped->crop_right = src->width - (cropX + cropW);
    cropped->crop_bottom = src->height - (cropY + cropH);
    int cr = av_frame_apply_cropping(cropped, AV_FRAME_CROP_UNALIGNED);
    if (cr < 0) {
      av_frame_free(&cropped);
      Napi::Error::New(env, "Failed to apply cropping").ThrowAsJavaScriptException();
      return false;
    }
    effective = cropped;
  }

  int srcW = effective->width;
  int srcH = effective->height;
  AVPixelFormat srcFmt = static_cast<AVPixelFormat>(effective->format);

  // Destination geometry/format
  int dstW = srcW, dstH = srcH;
  if (options.Has("resize") && options.Get("resize").IsObject()) {
    Napi::Object resize = options.Get("resize").As<Napi::Object>();
    if (resize.Has("width")) dstW = resize.Get("width").As<Napi::Number>().Int32Value();
    if (resize.Has("height")) dstH = resize.Get("height").As<Napi::Number>().Int32Value();
  }
  AVPixelFormat dstFmt = srcFmt;
  if (options.Has("format") && options.Get("format").IsString()) {
    dstFmt = ParseOutputFormat(options.Get("format").As<Napi::String>().Utf8Value(), srcFmt);
  }

  if (dstW <= 0 || dstH <= 0) {
    if (cropped) av_frame_free(&cropped);
    Napi::TypeError::New(env, "Invalid output dimensions").ThrowAsJavaScriptException();
    return false;
  }

  const bool needsWork = (dstW != srcW || dstH != srcH || dstFmt != srcFmt);

  int outSize = av_image_get_buffer_size(dstFmt, dstW, dstH, 1);
  if (outSize <= 0) {
    if (cropped) av_frame_free(&cropped);
    Napi::Error::New(env, "Failed to compute output buffer size").ThrowAsJavaScriptException();
    return false;
  }

  Napi::Value output = options.Has("output") ? options.Get("output") : env.Undefined();
  if (!ResolveOutputBuffer(env, output, static_cast<size_t>(outSize), dst)) {
    if (cropped) av_frame_free(&cropped);
    return false;
  }

  AVFrame* outFrame = effective;
  AVFrame* scaled = nullptr;
  SwsContext* sws = nullptr;
  AVFrame* planar = nullptr;
  SwsContext* toRgb = nullptr;

  if (needsWork) {
    const bool planarStep = NeedsPlanarStep(srcFmt, dstFmt, dstW != srcW || dstH != srcH, dstW, dstH);
    const AVPixelFormat scaledFmt = planarStep ? AV_PIX_FMT_YUV420P : dstFmt;
    sws = GetOrCreateSwsContext(srcW, srcH, srcFmt, dstW, dstH, scaledFmt, GetSourceColors(effective, scaledFmt));
    if (planarStep) {
      planar = GetOrCreateFrame(dstW, dstH, AV_PIX_FMT_YUV420P);
      toRgb = GetOrCreateSwsContext(dstW, dstH, AV_PIX_FMT_YUV420P, dstW, dstH, dstFmt, GetSourceColors(effective, dstFmt));
    }
    const bool direct = sws && PackedLayoutAligned(dst.Data(), dstFmt, dstW, dstH);
    if (sws && !direct) {
      scaled = GetOrCreateFrame(dstW, dstH, dstFmt);
    }
    if (!sws || (!direct && !scaled) || (planarStep && (!planar || !toRgb))) {
      if (cropped) av_frame_free(&cropped);
      Napi::Error::New(env, "Failed to allocate scaling context").ThrowAsJavaScriptException();
      return false;
    }
    if (scaled) {
      outFrame = scaled;
    }
  }

  job.effective = effective;
  job.cropped = cropped;
  job.scaled = scaled;
  job.sws = sws;
  job.planar = planar;
  job.toRgb = toRgb;
  job.outFrame = outFrame;
  job.srcH = srcH;
  job.dstW = dstW;
  job.dstH = dstH;
  job.dstFmt = dstFmt;
  job.outSize = outSize;
  return true;
}

int Scaler::RunJob(const ScaleJob& job, uint8_t* dst) {
  SwsContext* sws = job.sws;
  const AVFrame* src = job.effective;
  int srcH = job.srcH;
  if (job.planar) {
    int ret = sws_scale(sws, src->data, src->linesize, 0, srcH, job.planar->data, job.planar->linesize);
    if (ret < 0) {
      return ret;
    }
    sws = job.toRgb;
    src = job.planar;
    srcH = job.dstH;
  }
  if (sws && !job.scaled) {
    // sws writes the packed layout itself, no staging frame and no second pass
    uint8_t* planes[4];
    int linesizes[4];
    int ret = av_image_fill_arrays(planes, linesizes, dst, job.dstFmt, job.dstW, job.dstH, 1);
    if (ret < 0) {
      return ret;
    }
    ret = sws_scale(sws, src->data, src->linesize, 0, srcH, planes, linesizes);
    return ret < 0 ? ret : 0;
  }
  if (sws) {
    int ret = sws_scale(sws, src->data, src->linesize, 0, srcH, job.scaled->data, job.scaled->linesize);
    if (ret < 0) {
      return ret;
    }
  }
  // staging frame or pure crop: pack it into the buffer (alignment 1)
  av_image_copy_to_buffer(dst, job.outSize, (const uint8_t* const*)job.outFrame->data, job.outFrame->linesize,
                          static_cast<AVPixelFormat>(job.outFrame->format), job.outFrame->width, job.outFrame->height, 1);
  return 0;
}

Napi::Value Scaler::Close(const Napi::CallbackInfo& info) {
  // Freeing the pooled frames/contexts while a process() job still uses them
  // on the threadpool would be a use-after-free; wait bounded, then error
  // instead of crashing
  if (!GuardAsyncOps(info.Env(), async_ops_, "Scaler")) {
    return info.Env().Undefined();
  }
  CleanupFrames();
  CleanupSwsContexts();
  return info.Env().Undefined();
}

AVFrame* Scaler::GetOrCreateFrame(int width, int height, AVPixelFormat format) {
  FrameConfig config = {width, height, format};
  auto it = frame_pool_.find(config);
  if (it != frame_pool_.end()) {
    frame_lru_.splice(frame_lru_.begin(), frame_lru_, it->second.lru);
    return it->second.frame;
  }

  AVFrame* frame = av_frame_alloc();
  if (!frame) return nullptr;
  frame->width = width;
  frame->height = height;
  frame->format = format;
  if (av_frame_get_buffer(frame, 0) < 0) {
    av_frame_free(&frame);
    return nullptr;
  }
  frame_lru_.push_front(config);
  frame_pool_[config] = {frame, frame_lru_.begin()};

  if (frame_pool_.size() > kMaxFrameEntries) {
    auto victim = frame_pool_.find(frame_lru_.back());
    retired_frames_.push_back(victim->second.frame);
    frame_pool_.erase(victim);
    frame_lru_.pop_back();
  }
  return frame;
}

// sws_getContext assumes limited range BT.601, whatever the frame says
Scaler::SourceColors Scaler::GetSourceColors(const AVFrame* src, AVPixelFormat dst_fmt) {
  SourceColors colors;
  const AVPixFmtDescriptor* from = av_pix_fmt_desc_get(static_cast<AVPixelFormat>(src->format));
  const AVPixFmtDescriptor* to = av_pix_fmt_desc_get(dst_fmt);
  if (!from || !to || (from->flags & AV_PIX_FMT_FLAG_RGB) || from->nb_components < 3) {
    return colors;
  }
  colors.full_range = src->color_range == AVCOL_RANGE_JPEG;
  // only RGB needs the matrix, gray is the luma as it is
  if ((to->flags & AV_PIX_FMT_FLAG_RGB) && src->colorspace != AVCOL_SPC_UNSPECIFIED) {
    colors.space = src->colorspace;
  }
  return colors;
}

SwsContext* Scaler::GetOrCreateSwsContext(int src_w, int src_h, AVPixelFormat src_fmt, int dst_w, int dst_h, AVPixelFormat dst_fmt, SourceColors colors) {
  SwsConfig config = {src_w, src_h, dst_w, dst_h, src_fmt, dst_fmt, colors};
  auto it = sws_pool_.find(config);
  if (it != sws_pool_.end()) {
    sws_lru_.splice(sws_lru_.begin(), sws_lru_, it->second.lru);
    return it->second.sws;
  }

  SwsContext* sws = sws_getContext(src_w, src_h, src_fmt, dst_w, dst_h, dst_fmt, flags_, nullptr, nullptr, nullptr);
  if (!sws) return nullptr;
  if (colors.space != SWS_CS_DEFAULT || colors.full_range) {
    int *inv_table, *table;
    int src_range, dst_range, brightness, contrast, saturation;
    if (sws_getColorspaceDetails(sws, &inv_table, &src_range, &table, &dst_range, &brightness, &contrast, &saturation) >= 0) {
      const AVPixFmtDescriptor* to = av_pix_fmt_desc_get(dst_fmt);
      // YUV output keeps the range of its source, like the GPU scalers
      if (colors.full_range && !(to->flags & AV_PIX_FMT_FLAG_RGB)) {
        dst_range = 1;
      }
      sws_setColorspaceDetails(sws, sws_getCoefficients(colors.space), src_range || colors.full_range, table, dst_range, brightness, contrast, saturation);
    }
  }
  sws_lru_.push_front(config);
  sws_pool_[config] = {sws, sws_lru_.begin()};

  if (sws_pool_.size() > kMaxSwsEntries) {
    auto victim = sws_pool_.find(sws_lru_.back());
    retired_sws_.push_back(victim->second.sws);
    sws_pool_.erase(victim);
    sws_lru_.pop_back();
  }
  return sws;
}

void Scaler::DrainRetired() {
  if (async_ops_.Active() > 0) return;
  for (AVFrame* f : retired_frames_) av_frame_free(&f);
  retired_frames_.clear();
  for (SwsContext* s : retired_sws_) sws_freeContext(s);
  retired_sws_.clear();
}

void Scaler::CleanupFrames() {
  for (auto& p : frame_pool_) {
    if (p.second.frame) av_frame_free(&p.second.frame);
  }
  frame_pool_.clear();
  frame_lru_.clear();
  for (AVFrame* f : retired_frames_) av_frame_free(&f);
  retired_frames_.clear();
}

void Scaler::CleanupSwsContexts() {
  for (auto& p : sws_pool_) {
    if (p.second.sws) sws_freeContext(p.second.sws);
  }
  sws_pool_.clear();
  sws_lru_.clear();
  for (SwsContext* s : retired_sws_) sws_freeContext(s);
  retired_sws_.clear();
}

} // namespace ffmpeg
