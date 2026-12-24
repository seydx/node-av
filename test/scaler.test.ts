import assert from 'node:assert';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  AV_HWDEVICE_TYPE_D3D11VA,
  AV_HWDEVICE_TYPE_D3D12VA,
  AV_HWDEVICE_TYPE_DXVA2,
  AV_PIX_FMT_YUV420P,
  AVCOL_RANGE_JPEG,
  AVCOL_RANGE_MPEG,
  AVCOL_SPC_BT709,
  AVCOL_SPC_SMPTE170M,
  Decoder,
  Demuxer,
  HardwareContext,
  Scaler,
} from '../src/index.js';
import { Frame, HardwareDeviceContext, Rational } from '../src/lib/index.js';
import { getInputFile, prepareTestEnvironment, skipInCI } from './index.js';

import type { AVColorRange, AVHWDeviceType } from '../src/index.js';

prepareTestEnvironment();

const inputFile = getInputFile('demux.mp4');

// Create a full-range yuv420p frame with the Y plane split vertically:
// left half `leftY`, right half `rightY` (neutral chroma).
function halfFrame(width: number, height: number, leftY: number, rightY: number): Frame {
  const frame = new Frame();
  frame.alloc();
  frame.width = width;
  frame.height = height;
  frame.format = AV_PIX_FMT_YUV420P;
  frame.colorRange = AVCOL_RANGE_JPEG;
  frame.pts = 0n;
  frame.timeBase = new Rational(1, 25);
  frame.getBuffer();

  const planes = frame.data!;
  const linesize = frame.linesize[0];
  const half = width >> 1;
  for (let row = 0; row < height; row++) {
    planes[0].fill(leftY, row * linesize, row * linesize + half);
    planes[0].fill(rightY, row * linesize + half, row * linesize + width);
  }
  planes[1].fill(128);
  planes[2].fill(128);
  return frame;
}

// Create a full-range yuv420p frame filled with a single luma value.
function solidFrame(width: number, height: number, y: number): Frame {
  return halfFrame(width, height, y, y);
}

// Decode a JPEG buffer and return its dimensions and mean luma.
async function decodeJpeg(jpeg: Buffer): Promise<{ mean: number; width: number; height: number }> {
  const input = await Demuxer.open(jpeg);
  const video = input.video();
  assert.ok(video, 'No video stream in JPEG');
  const decoder = await Decoder.create(video);
  try {
    for await (const packet of input.packets(video.index)) {
      for await (const frame of decoder.frames(packet)) {
        if (frame) {
          const width = frame.width;
          const height = frame.height;
          const linesize = frame.linesize[0];
          const yPlane = frame.data![0];
          let sum = 0;
          for (let row = 0; row < height; row++) {
            for (let col = 0; col < width; col++) {
              sum += yPlane[row * linesize + col];
            }
          }
          frame.free();
          return { mean: sum / (width * height), width, height };
        }
      }
    }
    throw new Error('No frame decoded from JPEG');
  } finally {
    decoder.close();
    await input.close();
  }
}

// Decode the first video frame from the test file, or a later one after `skip` frames.
async function firstFrame(
  hardware?: HardwareContext | null,
  file = inputFile,
  skip = 0,
): Promise<{ frame: Frame; width: number; height: number; close: () => Promise<void> }> {
  const input = await Demuxer.open(file);
  const video = input.video();
  assert.ok(video, 'No video stream');
  const decoder = await Decoder.create(video, hardware ? { hardware } : {});

  for await (const packet of input.packets(video.index)) {
    for await (const frame of decoder.frames(packet)) {
      if (frame && skip-- > 0) {
        frame.free();
      } else if (frame) {
        const width = frame.width;
        const height = frame.height;
        return {
          frame,
          width,
          height,
          close: async () => {
            frame.free();
            decoder.close();
            await input.close();
          },
        };
      }
    }
  }
  decoder.close();
  await input.close();
  throw new Error('No frame decoded');
}

describe('Scaler', () => {
  describe('scale + convert', () => {
    it('produces correctly sized buffers for each output format', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();

      try {
        const rgb = await scaler.toBuffer(frame, { resize: { width: 640, height: 360 }, format: 'rgb' });
        assert.strictEqual(rgb.length, 640 * 360 * 3, 'rgb24 = w*h*3');

        const rgba = await scaler.toBuffer(frame, { resize: { width: 320, height: 180 }, format: 'rgba' });
        assert.strictEqual(rgba.length, 320 * 180 * 4, 'rgba = w*h*4');

        const gray = await scaler.toBuffer(frame, { resize: { width: 320, height: 180 }, format: 'gray' });
        assert.strictEqual(gray.length, 320 * 180, 'gray8 = w*h');

        const nv12 = await scaler.toBuffer(frame, { resize: { width: 320, height: 180 }, format: 'nv12' });
        assert.strictEqual(nv12.length, (320 * 180 * 3) / 2, 'nv12 = w*h*1.5');

        const yuv = await scaler.toBuffer(frame, { resize: { width: 160, height: 120 }, format: 'yuv420p' });
        assert.strictEqual(yuv.length, (160 * 120 * 3) / 2, 'yuv420p = w*h*1.5');
      } finally {
        await close();
      }
    });

    it('keeps source dimensions when no resize is given', async () => {
      const { frame, width, height, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const rgb = await scaler.toBuffer(frame, { format: 'rgb' });
        assert.strictEqual(rgb.length, width * height * 3);
      } finally {
        await close();
      }
    });

    it('the sync variant matches the async result', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const asyncBuf = await scaler.toBuffer(frame, { resize: { width: 320, height: 180 }, format: 'rgb' });
        const syncBuf = scaler.toBufferSync(frame, { resize: { width: 320, height: 180 }, format: 'rgb' });
        assert.ok(asyncBuf.equals(syncBuf), 'sync and async buffers must be identical');
      } finally {
        await close();
      }
    });
  });

  describe('crop', () => {
    it('crops + scales to the requested size', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const out = await scaler.toBuffer(frame, { crop: { x: 16, y: 16, width: 128, height: 96 }, resize: { width: 64, height: 48 }, format: 'rgb' });
        assert.strictEqual(out.length, 64 * 48 * 3);
      } finally {
        await close();
      }
    });

    it('crops without resize (output = crop size)', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const out = await scaler.toBuffer(frame, { crop: { x: 0, y: 0, width: 64, height: 64 }, format: 'rgb' });
        assert.strictEqual(out.length, 64 * 64 * 3);
      } finally {
        await close();
      }
    });

    it('a top-left crop differs from a bottom-right crop (actually crops)', async () => {
      const { frame, width, height, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const cw = Math.min(64, width >> 1);
        const ch = Math.min(64, height >> 1);
        const tl = await scaler.toBuffer(frame, { crop: { x: 0, y: 0, width: cw, height: ch }, format: 'rgb' });
        const br = await scaler.toBuffer(frame, { crop: { x: width - cw, y: height - ch, width: cw, height: ch }, format: 'rgb' });
        assert.strictEqual(tl.length, br.length);
        assert.ok(!tl.equals(br), 'Different crop regions should yield different pixels');
      } finally {
        await close();
      }
    });

    it('applies the crop when the target size equals the frame size', async () => {
      const { frame, width, height, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const resize = { width, height };
        const plain = await scaler.toBuffer(frame, { resize, format: 'rgb' });
        const cropped = await scaler.toBuffer(frame, { crop: { x: 0, y: 0, width: width >> 1, height: height >> 1 }, resize, format: 'rgb' });
        assert.strictEqual(cropped.length, width * height * 3);
        assert.ok(!plain.equals(cropped), 'A crop must change the output even when the target size matches the source');
      } finally {
        await close();
      }
    });

    it('rejects an out-of-bounds crop', async () => {
      const { frame, width, height, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        await assert.rejects(scaler.toBuffer(frame, { crop: { x: width - 10, y: 0, width: 100, height: 10 } }), /crop/i);
        await assert.rejects(scaler.toBuffer(frame, { crop: { x: 0, y: 0, width: 10, height: height + 10 } }), /crop/i);
      } finally {
        await close();
      }
    });
  });

  describe('colors', () => {
    // pure red: limited range BT.709, limited range BT.601, full range BT.709
    const reds = [
      { name: 'limited range BT.709', yuv: [63, 102, 240], range: AVCOL_RANGE_MPEG, space: AVCOL_SPC_BT709, luma: 55 },
      { name: 'limited range BT.601', yuv: [81, 90, 240], range: AVCOL_RANGE_MPEG, space: AVCOL_SPC_SMPTE170M, luma: 76 },
      { name: 'full range BT.709', yuv: [54, 99, 255], range: AVCOL_RANGE_JPEG, space: AVCOL_SPC_BT709, luma: 54 },
    ];

    function redFrame({ yuv, range, space }: (typeof reds)[number]): Frame {
      const frame = solidFrame(320, 240, yuv[0]);
      frame.data![1].fill(yuv[1]);
      frame.data![2].fill(yuv[2]);
      frame.colorRange = range;
      frame.colorSpace = space;
      return frame;
    }

    function assertPixel(actual: Buffer, expected: number[], message: string): void {
      expected.forEach((value, i) =>
        assert.ok(Math.abs(actual[i] - value) <= 3, `${message}: expected ${expected.join(',')}, got ${[...actual.subarray(0, expected.length)].join(',')}`),
      );
    }

    it('uses the matrix and range of the frame for RGB', async () => {
      using scaler = new Scaler();
      for (const red of [...reds, reds[0]]) {
        using frame = redFrame(red);
        for (const resize of [undefined, { width: 160, height: 120 }]) {
          assertPixel(await scaler.toBuffer(frame, { resize, format: 'rgb' }), [255, 0, 0], red.name);
          assertPixel(scaler.toBufferSync(frame, { resize, format: 'rgba' }), [255, 0, 0, 255], `${red.name}, sync`);
        }
      }
    });

    it('converts every pixel to RGB, at even and odd sizes', async () => {
      const frame = solidFrame(640, 360, 40);
      const luma = frame.data![0];
      for (let row = 0; row < 360; row++) {
        for (let col = 0; col < 640; col += 16) {
          if (((row >> 4) + (col >> 4)) % 2) {
            luma.fill(220, row * frame.linesize[0] + col, row * frame.linesize[0] + col + 16);
          }
        }
      }
      using scaler = new Scaler();
      const sizes = [
        [640, 360],
        [112, 112],
        [16, 16],
        [14, 16],
        [114, 90],
        [113, 112],
        [112, 113],
        [321, 181],
      ];

      try {
        for (const [width, height] of sizes) {
          const resize = { width, height };
          const rgb = await scaler.toBuffer(frame, { resize, format: 'rgb' });
          const gray = await scaler.toBuffer(frame, { resize, format: 'gray' });
          // without color every channel is the luma
          const wrong = rgb.findIndex((value, i) => Math.abs(value - gray[Math.floor(i / 3)]) > 3);
          assert.strictEqual(wrong, -1, `${width}x${height}: byte ${wrong} is off`);
        }
      } finally {
        frame.free();
      }
    });

    it('returns the luma in full range as gray', async () => {
      using scaler = new Scaler();
      for (const red of reds) {
        using frame = redFrame(red);
        assertPixel(await scaler.toBuffer(frame, { resize: { width: 160, height: 120 }, format: 'gray' }), [red.luma], red.name);
        const { mean } = await decodeJpeg(await scaler.toPng(frame, { format: 'gray' }));
        assert.ok(Math.abs(mean - red.luma) <= 2, `${red.name}, png: expected ${red.luma}, got ${mean.toFixed(1)}`);
      }
    });

    it('keeps the samples of a full range frame for YUV', async () => {
      using scaler = new Scaler();
      using frame = redFrame(reds[2]);
      const nv12 = await scaler.toBuffer(frame, { resize: { width: 160, height: 120 }, format: 'nv12' });
      assertPixel(nv12, [54], 'luma');
      assertPixel(nv12.subarray(160 * 120), [99, 255], 'chroma');
    });
  });

  describe('toJpeg / toPng', () => {
    it('encodes a valid JPEG and respects quality', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const hi = await scaler.toJpeg(frame, { resize: { width: 320, height: 240 }, quality: 95 });
        const lo = await scaler.toJpeg(frame, { resize: { width: 320, height: 240 }, quality: 10 });

        // SOI + EOI markers
        assert.strictEqual(hi[0], 0xff);
        assert.strictEqual(hi[1], 0xd8);
        assert.strictEqual(hi[hi.length - 2], 0xff);
        assert.strictEqual(hi[hi.length - 1], 0xd9);

        // Higher quality => larger file. A single pooled encoder serves both.
        assert.ok(hi.length > lo.length, `q95 (${hi.length}) should exceed q10 (${lo.length})`);
      } finally {
        await close();
      }
    });

    it('converts limited range to the full range of a JPEG', async () => {
      using scaler = new Scaler();
      const resize = { width: 160, height: 120 };
      for (const [range, y, expected] of [
        [AVCOL_RANGE_MPEG, 16, 0],
        [AVCOL_RANGE_MPEG, 235, 255],
        [AVCOL_RANGE_JPEG, 16, 16],
        [AVCOL_RANGE_JPEG, 235, 235],
        [AVCOL_RANGE_MPEG, 16, 0],
      ]) {
        using frame = solidFrame(320, 240, y);
        frame.colorRange = range as AVColorRange;
        const { mean } = await decodeJpeg(await scaler.toJpeg(frame, { resize }));
        const sync = await decodeJpeg(scaler.toJpegSync(frame, { resize }));
        assert.ok(Math.abs(mean - expected) <= 2, `luma ${y} in range ${range} should become ${expected}, got ${mean.toFixed(1)}`);
        assert.ok(Math.abs(sync.mean - expected) <= 2, `sync: luma ${y} in range ${range} should become ${expected}, got ${sync.mean.toFixed(1)}`);
      }
    });

    it('converts BT.709 to the BT.601 matrix of a JPEG', async () => {
      using scaler = new Scaler();
      // pure red in limited range BT.709, 76 in full range BT.601
      using frame = solidFrame(320, 240, 63);
      frame.data![1].fill(102);
      frame.data![2].fill(240);
      frame.colorRange = AVCOL_RANGE_MPEG;
      frame.colorSpace = AVCOL_SPC_BT709;
      const { mean } = await decodeJpeg(await scaler.toJpeg(frame));
      assert.ok(Math.abs(mean - 76) <= 2, `red should have luma 76, got ${mean.toFixed(1)}`);
    });

    it('encodes a cropped region to JPEG', async () => {
      const { frame, width, height, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const jpg = await scaler.toJpeg(frame, { crop: { x: 0, y: 0, width: width >> 1, height: height >> 1 }, resize: { width: 160, height: 120 } });
        assert.strictEqual(jpg[0], 0xff);
        assert.strictEqual(jpg[1], 0xd8);
        assert.ok(jpg.length > 0);
      } finally {
        await close();
      }
    });

    it('encodes a valid PNG (rgb and gray)', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const rgb = await scaler.toPng(frame, { resize: { width: 200, height: 150 } });
        const gray = await scaler.toPng(frame, { resize: { width: 200, height: 150 }, format: 'gray' });
        // PNG signature
        for (const png of [rgb, gray]) {
          assert.deepStrictEqual([png[0], png[1], png[2], png[3]], [0x89, 0x50, 0x4e, 0x47]);
        }
        // Gray has one channel; for the same dimensions it should be smaller than rgb.
        assert.ok(gray.length < rgb.length, `gray (${gray.length}) should be smaller than rgb (${rgb.length})`);
      } finally {
        await close();
      }
    });

    it('the sync JPEG variant produces a valid image', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const jpg = scaler.toJpegSync(frame, { resize: { width: 320, height: 240 }, quality: 80 });
        assert.strictEqual(jpg[0], 0xff);
        assert.strictEqual(jpg[1], 0xd8);
        assert.strictEqual(jpg[jpg.length - 1], 0xd9);
      } finally {
        await close();
      }
    });

    it('encodes hardware frames to JPEG (GPU scale + download)', skipInCI, async () => {
      const hw = HardwareContext.auto();
      if (!hw) {
        console.log('No hardware acceleration available - skipping HW toJpeg test');
        return;
      }
      try {
        const { frame, close } = await firstFrame(hw);
        using scaler = new Scaler({ hardware: hw });
        try {
          if (!frame.isHwFrame()) {
            return;
          }
          const jpg = await scaler.toJpeg(frame, { resize: { width: 320, height: 240 }, quality: 80 });
          assert.strictEqual(jpg[0], 0xff);
          assert.strictEqual(jpg[1], 0xd8);
          assert.strictEqual(jpg[jpg.length - 1], 0xd9);
        } finally {
          await close();
        }
      } finally {
        hw.dispose();
      }
    });
  });

  describe('concurrency', () => {
    it('keeps concurrent scales on one cached graph from mixing up outputs', async () => {
      using scaler = new Scaler();
      // Same source dims + same output config -> all eight calls share one cached
      // graph and one pooled encoder; each output must still match its own input.
      const lumas = Array.from({ length: 8 }, (_, i) => 40 + i * 25);
      const frames = lumas.map((y) => solidFrame(640, 480, y));
      try {
        const jpegs = await Promise.all(frames.map(async (frame) => await scaler.toJpeg(frame, { resize: { width: 320, height: 240 } })));

        for (let i = 0; i < jpegs.length; i++) {
          const { mean, width, height } = await decodeJpeg(jpegs[i]);
          assert.strictEqual(width, 320);
          assert.strictEqual(height, 240);
          assert.ok(Math.abs(mean - lumas[i]) <= 3, `output ${i}: mean luma ${mean} should match input luma ${lumas[i]}`);
        }
      } finally {
        for (const frame of frames) {
          frame.free();
        }
      }
    });

    it('survives concurrent scales under cache pressure (maxCacheSize 1)', async () => {
      using scaler = new Scaler({ maxCacheSize: 1 });
      // Four distinct output sizes on a cache of one: every call evicts another
      // call's graph (and pooled encoder) while it may still be in flight.
      const sizes = [
        { width: 320, height: 240 },
        { width: 160, height: 120 },
        { width: 200, height: 150 },
        { width: 128, height: 96 },
      ];
      const jobs = Array.from({ length: 16 }, (_, i) => ({ size: sizes[i % sizes.length], luma: 30 + i * 12 }));
      const frames = jobs.map((job) => solidFrame(640, 480, job.luma));
      try {
        const jpegs = await Promise.all(frames.map(async (frame, i) => await scaler.toJpeg(frame, { resize: jobs[i].size })));

        for (let i = 0; i < jpegs.length; i++) {
          const { mean, width, height } = await decodeJpeg(jpegs[i]);
          assert.strictEqual(width, jobs[i].size.width, `output ${i} width`);
          assert.strictEqual(height, jobs[i].size.height, `output ${i} height`);
          assert.ok(Math.abs(mean - jobs[i].luma) <= 3, `output ${i}: mean luma ${mean} should match input luma ${jobs[i].luma}`);
        }
      } finally {
        for (const frame of frames) {
          frame.free();
        }
      }
    });

    it('a sync call while an async call is in flight corrupts neither', async () => {
      using scaler = new Scaler();
      using a = solidFrame(640, 480, 60);
      using b = solidFrame(640, 480, 180);

      // The async call has already claimed the cached graph when the sync call
      // lands; the sync call must detour around it instead of interleaving.
      const pending = scaler.toJpeg(a, { resize: { width: 320, height: 240 } });
      const syncJpeg = scaler.toJpegSync(b, { resize: { width: 320, height: 240 } });
      const asyncJpeg = await pending;

      const asyncResult = await decodeJpeg(asyncJpeg);
      const syncResult = await decodeJpeg(syncJpeg);
      assert.ok(Math.abs(asyncResult.mean - 60) <= 3, `async output mean ${asyncResult.mean} should be ~60`);
      assert.ok(Math.abs(syncResult.mean - 180) <= 3, `sync output mean ${syncResult.mean} should be ~180`);
    });
  });

  describe('idleTimeout', () => {
    // Every toJpeg size goes through a filter graph, for software frames too
    const cached = (scaler: Scaler): string[] => [...(scaler as unknown as { graphs: Map<string, unknown> }).graphs.keys()];
    const size = (width: number) => ({ resize: { width, height: 64 } });

    it('closes unused graphs, keeps the one in use and builds a closed one again', async () => {
      using frame = solidFrame(256, 256, 120);
      using scaler = new Scaler({ idleTimeout: 2000 });

      await scaler.toJpeg(frame, size(64));
      await scaler.toJpeg(frame, size(96));
      assert.equal(cached(scaler).length, 2);

      await sleep(2100);
      scaler.toJpegSync(frame, size(96));
      assert.deepEqual(cached(scaler), ['sw_96x64_jpeg']);

      const again = await decodeJpeg(await scaler.toJpeg(frame, size(64)));
      assert.equal(again.width, 64);
      assert.ok(Math.abs(again.mean - 120) < 3, `mean ${again.mean}`);
    });

    it('keeps unused graphs by default', async () => {
      using frame = solidFrame(256, 256, 120);
      using scaler = new Scaler();
      await scaler.toJpeg(frame, size(64));
      await sleep(50);
      await scaler.toJpeg(frame, size(96));
      assert.equal(cached(scaler).length, 2);
    });

    it('does not close a graph that is still in use', async () => {
      using frame = solidFrame(256, 256, 120);
      using scaler = new Scaler({ idleTimeout: 0 });
      const jpegs = await Promise.all(Array.from({ length: 24 }, (_, i) => scaler.toJpeg(frame, size(64 + (i % 6) * 16))));
      assert.ok(jpegs.every((jpeg) => jpeg[0] === 0xff && jpeg[1] === 0xd8));
    });
  });

  describe('crop across source changes', () => {
    it('applies the current crop after a source dimension change rebuilds the graph', async () => {
      using scaler = new Scaler();
      // Left half dark (50), right half bright (200) - the decoded mean tells us
      // which region was actually cropped.
      using small = halfFrame(640, 480, 50, 200);
      using large = halfFrame(960, 720, 50, 200);
      const resize = { width: 160, height: 120 };

      // Establish the graph; this first crop is baked into the graph description.
      const first = await scaler.toJpeg(small, { crop: { x: 320, y: 0, width: 320, height: 480 }, resize });
      assert.ok(Math.abs((await decodeJpeg(first)).mean - 200) <= 3, 'first crop should isolate the bright right half');

      // Re-aim to the left half via runtime command.
      const second = await scaler.toJpeg(small, { crop: { x: 0, y: 0, width: 320, height: 480 }, resize });
      assert.ok(Math.abs((await decodeJpeg(second)).mean - 50) <= 3, 'second crop should isolate the dark left half');

      // Source dimensions change (camera renegotiation): the rebuilt graph must
      // use THIS crop, not the one baked in at build time.
      const third = await scaler.toJpeg(large, { crop: { x: 480, y: 0, width: 480, height: 720 }, resize });
      assert.ok(Math.abs((await decodeJpeg(third)).mean - 200) <= 3, 'crop after source change should isolate the bright right half');

      // And a different crop on the new source still works.
      const fourth = await scaler.toJpeg(large, { crop: { x: 0, y: 0, width: 480, height: 720 }, resize });
      assert.ok(Math.abs((await decodeJpeg(fourth)).mean - 50) <= 3, 'subsequent crop on the new source should isolate the dark left half');
    });
  });

  describe('output buffer', () => {
    it('writes into options.output and hands it back', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const options = { resize: { width: 320, height: 180 }, format: 'rgb' } as const;
        const expected = scaler.toBufferSync(frame, options);

        const output = Buffer.alloc(expected.length);
        const got = await scaler.toBuffer(frame, { ...options, output });
        assert.ok(got === output, 'an output of the exact size comes back as is');
        assert.ok(output.equals(expected));

        const syncOutput = Buffer.alloc(expected.length);
        assert.ok(scaler.toBufferSync(frame, { ...options, output: syncOutput }) === syncOutput, 'the sync variant hands the output back too');
        assert.ok(syncOutput.equals(expected));
      } finally {
        await close();
      }
    });

    it('returns a view of the first bytes of a larger output and leaves the rest untouched', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const options = { resize: { width: 416, height: 234 }, format: 'rgb' } as const;
        const expected = scaler.toBufferSync(frame, options);
        const arena = Buffer.alloc(expected.length + 96, 0xab);
        const output = arena.subarray(32);

        for (const got of [await scaler.toBuffer(frame, { ...options, output }), scaler.toBufferSync(frame, { ...options, output })]) {
          assert.ok(got.buffer === arena.buffer && got.byteOffset === output.byteOffset, 'the result is a view of the output');
          assert.strictEqual(got.length, expected.length);
          assert.ok(got.equals(expected));
          assert.ok(
            arena.subarray(0, 32).every((b) => b === 0xab),
            'nothing written before the output',
          );
          assert.ok(
            arena.subarray(32 + expected.length).every((b) => b === 0xab),
            'nothing written past the result',
          );
        }
      } finally {
        await close();
      }
    });

    it('writes the same bytes into aligned and unaligned outputs', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        // rows of 960, 1248, 1280 and 320 bytes are written by swscale directly; 900 and 150, rgba 300 wide (x86 writes
        // it in 8-pixel blocks) and an odd start go through a staging frame
        const cases = [
          { resize: { width: 320, height: 180 }, format: 'rgb' },
          { resize: { width: 416, height: 234 }, format: 'rgb' },
          { resize: { width: 300, height: 300 }, format: 'rgb' },
          { resize: { width: 320, height: 180 }, format: 'rgba' },
          { resize: { width: 300, height: 300 }, format: 'rgba' },
          { crop: { x: 0, y: 0, width: 300, height: 200 }, format: 'rgba' },
          { resize: { width: 320, height: 180 }, format: 'gray' },
          { resize: { width: 150, height: 84 }, format: 'gray' },
          { resize: { width: 320, height: 320 }, format: 'nv12' },
          { crop: { x: 11, y: 7, width: 133, height: 91 }, resize: { width: 640, height: 640 }, format: 'rgb' },
        ] as const;
        for (const options of cases) {
          const name = JSON.stringify(options);
          const expected = scaler.toBufferSync(frame, options);
          const size = expected.length;
          const alignedArena = Buffer.alloc(size + 64, 0xab);
          const oddArena = Buffer.alloc(size + 65, 0xab);
          assert.ok((await scaler.toBuffer(frame, { ...options, output: alignedArena.subarray(0, size) })).equals(expected), name);
          assert.ok(scaler.toBufferSync(frame, { ...options, output: oddArena.subarray(1, 1 + size) }).equals(expected), name);
          assert.ok(
            alignedArena.subarray(size).every((b) => b === 0xab) && oddArena[0] === 0xab && oddArena.subarray(1 + size).every((b) => b === 0xab),
            `${name}: nothing written outside the output`,
          );
        }
      } finally {
        await close();
      }
    });

    it('takes the output for a pure crop too', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const options = { crop: { x: 16, y: 8, width: 96, height: 64 } };
        const expected = await scaler.toBuffer(frame, options);
        const output = Buffer.alloc(expected.length);
        assert.ok((await scaler.toBuffer(frame, { ...options, output })) === output, 'a pure crop is copied into the output');
        assert.ok(output.equals(expected));
      } finally {
        await close();
      }
    });

    it('rejects an output that is too small or not a Buffer', async () => {
      const { frame, close } = await firstFrame();
      using scaler = new Scaler();
      try {
        const options = { resize: { width: 320, height: 180 }, format: 'rgb' } as const;
        assert.throws(() => scaler.toBufferSync(frame, { ...options, output: Buffer.alloc(320 * 180 * 3 - 1) }), TypeError);
        await assert.rejects(scaler.toBuffer(frame, { ...options, output: Buffer.alloc(16) }), TypeError);
        const size = 320 * 180 * 3;
        for (const output of [
          new Uint8Array(size),
          new ArrayBuffer(size),
          new DataView(new ArrayBuffer(size)),
          new Float32Array(size / 4 + 16),
          new Uint16Array(size / 2),
        ]) {
          const name = output.constructor.name;
          await assert.rejects(scaler.toBuffer(frame, { ...options, output: output as unknown as Buffer }), TypeError, name);
          assert.throws(() => scaler.toBufferSync(frame, { ...options, output: output as unknown as Buffer }), TypeError, name);
        }
      } finally {
        await close();
      }
    });
  });

  describe('lifecycle', () => {
    it('rejects after dispose', async () => {
      const { frame, close } = await firstFrame();
      const scaler = new Scaler();
      try {
        await scaler.toBuffer(frame, { format: 'rgb' });
        scaler.close();
        scaler.close(); // idempotent
        await assert.rejects(scaler.toBuffer(frame, { format: 'rgb' }), /disposed/);
      } finally {
        await close();
      }
    });
  });

  describe('hardware', () => {
    it('processes hardware frames on the GPU (with hardware context)', skipInCI, async () => {
      const hw = HardwareContext.auto();
      if (!hw) {
        console.log('No hardware acceleration available - skipping HW scaler test');
        return;
      }

      try {
        const { frame, width, height, close } = await firstFrame(hw);
        using scaler = new Scaler({ hardware: hw });
        try {
          if (!frame.isHwFrame()) {
            console.log('Decoder produced a software frame - skipping GPU-specific assertions');
            return;
          }
          // GPU scale + convert, download small result.
          const rgb = await scaler.toBuffer(frame, { resize: { width: 320, height: 180 }, format: 'rgb' });
          assert.strictEqual(rgb.length, 320 * 180 * 3);

          // GPU crop + scale, cached per config (reused on repeat).
          const cw = width >> 1;
          const ch = height >> 1;
          const a = await scaler.toBuffer(frame, { crop: { x: 0, y: 0, width: cw, height: ch }, resize: { width: 224, height: 224 }, format: 'rgb' });
          const a2 = await scaler.toBuffer(frame, { crop: { x: 0, y: 0, width: cw, height: ch }, resize: { width: 224, height: 224 }, format: 'rgb' });
          assert.strictEqual(a.length, 224 * 224 * 3);
          assert.ok(a.equals(a2), 'Cached GPU graph should be stable across identical calls');

          // Same output size, different crop regions: one shared graph reconfigured
          // per frame via sendCommand must yield different pixels.
          const tl = await scaler.toBuffer(frame, { crop: { x: 0, y: 0, width: cw, height: ch }, resize: { width: 128, height: 128 }, format: 'rgb' });
          const br = await scaler.toBuffer(frame, { crop: { x: width - cw, y: height - ch, width: cw, height: ch }, resize: { width: 128, height: 128 }, format: 'rgb' });
          assert.strictEqual(tl.length, br.length);
          assert.ok(!tl.equals(br), 'Different crops (via sendCommand on one graph) should yield different pixels');

          // Re-aiming back to the original crop must reproduce the original result.
          const tl2 = await scaler.toBuffer(frame, { crop: { x: 0, y: 0, width: cw, height: ch }, resize: { width: 128, height: 128 }, format: 'rgb' });
          assert.ok(tl.equals(tl2), 'Re-aiming the crop back must reproduce identical pixels');

          // Rejects an out-of-bounds crop on the hardware path too.
          await assert.rejects(scaler.toBuffer(frame, { crop: { x: width - 4, y: 0, width: 64, height: 16 } }), /crop/i);
        } finally {
          await close();
        }
      } finally {
        hw.dispose();
      }
    });

    it('applies the crop when the target size equals the frame size (GPU)', skipInCI, async () => {
      const hw = HardwareContext.auto();
      if (!hw) {
        console.log('No hardware acceleration available - skipping HW same-size crop test');
        return;
      }

      try {
        const { frame, width, height, close } = await firstFrame(hw);
        using scaler = new Scaler({ hardware: hw });
        try {
          if (!frame.isHwFrame()) {
            return;
          }
          // Hardware scalers may skip themselves when input and output size match;
          // the crop must survive that (scale_vaapi silently dropped it).
          const resize = { width, height };
          const plain = await scaler.toBuffer(frame, { resize, format: 'rgb' });
          const cropped = await scaler.toBuffer(frame, { crop: { x: 0, y: 0, width: width >> 1, height: height >> 1 }, resize, format: 'rgb' });
          assert.strictEqual(cropped.length, width * height * 3);
          assert.ok(!plain.equals(cropped), 'A crop must change the output even when the target size matches the source');
        } finally {
          await close();
        }
      } finally {
        hw.dispose();
      }
    });

    // 1080 and 360 lines are padded in GPU memory, which made vpp_qsv ignore the crop;
    // scale_vulkan applied it twice
    it('crops the same region as in software on every device', skipInCI, async () => {
      const meanDiff = (a: Buffer, b: Buffer) => {
        let sum = 0;
        for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
        return sum / a.length;
      };

      for (const file of ['bunny-30s.mp4', 'hevc-10bit.mp4']) {
        // the first clip starts black
        const soft = await firstFrame(null, getInputFile(file), 30);
        using cpu = new Scaler();
        const { width, height } = soft;
        const resize = { width: 160, height: 160 };
        const crops = [
          { x: width >> 1, y: 0, width: width >> 2, height: height >> 2 },
          { x: width >> 3, y: height >> 1, width: width >> 1, height: height >> 1 },
        ];

        try {
          const full = await cpu.toBuffer(soft.frame, { resize, format: 'rgb' });

          for (const deviceType of HardwareDeviceContext.iterateTypes()) {
            const hw = HardwareContext.create(deviceType);
            if (!hw) continue;
            const hard = await firstFrame(hw, getInputFile(file), 30).catch(() => null);
            try {
              if (!hard?.frame.isHwFrame()) continue;
              using scaler = new Scaler({ hardware: hw });
              for (const crop of crops) {
                const expected = await cpu.toBuffer(soft.frame, { crop, resize, format: 'rgb' });
                const actual = await scaler.toBuffer(hard.frame, { crop, resize, format: 'rgb' });
                const off = meanDiff(actual, expected);
                assert.ok(off < meanDiff(actual, full) / 2, `${hw.deviceTypeName} cropped the wrong region of ${file} (off by ${off.toFixed(1)})`);
              }
            } finally {
              await hard?.close();
              hw.dispose();
            }
          }
        } finally {
          await soft.close();
        }
      }
    });

    it('downloads hardware frames when no hardware context is given (fallback)', skipInCI, async () => {
      const hw = HardwareContext.auto();
      if (!hw) {
        console.log('No hardware acceleration available - skipping HW fallback test');
        return;
      }

      try {
        const { frame, close } = await firstFrame(hw);
        using scaler = new Scaler(); // no hardware context -> download fallback
        try {
          if (!frame.isHwFrame()) {
            return;
          }
          const rgb = await scaler.toBuffer(frame, { resize: { width: 320, height: 180 }, format: 'rgb' });
          assert.strictEqual(rgb.length, 320 * 180 * 3);
        } finally {
          await close();
        }
      } finally {
        hw.dispose();
      }
    });

    it('downloads first where the GPU scaler cannot crop or scale', skipInCI, async () => {
      const hw = HardwareContext.auto();
      if (!hw) {
        console.log('No hardware acceleration available - skipping HW download test');
        return;
      }

      try {
        const { frame, width, height, close } = await firstFrame(hw);
        using cpu = new Scaler();
        try {
          if (!frame.isHwFrame()) {
            return;
          }
          // Only the device type decides; the frames stay on the real device
          const as = (deviceType: AVHWDeviceType, deviceTypeName: string) => new Scaler({ hardware: { deviceType, deviceTypeName } as HardwareContext });
          const crop = { crop: { x: width >> 1, y: height >> 1, width: width >> 1, height: height >> 1 }, resize: { width: 128, height: 72 }, format: 'rgb' } as const;
          const full = { resize: { width: 128, height: 72 }, format: 'rgb' } as const;

          // scale_d3d11 and scale_d3d12 scale on the GPU but ignore the crop
          for (const [deviceType, name] of [
            [AV_HWDEVICE_TYPE_D3D11VA, 'd3d11va'],
            [AV_HWDEVICE_TYPE_D3D12VA, 'd3d12va'],
          ] as const) {
            using scaler = as(deviceType, name);
            assert.ok((await scaler.toBuffer(frame, crop)).equals(await cpu.toBuffer(frame, crop)), `${name} crop`);
            assert.ok(scaler.toBufferSync(frame, crop).equals(cpu.toBufferSync(frame, crop)), `${name} crop (sync)`);
            assert.ok((await scaler.toJpeg(frame, crop)).equals(await cpu.toJpeg(frame, crop)), `${name} crop to JPEG`);
          }

          // DXVA2 has no scaler at all
          using dxva2 = as(AV_HWDEVICE_TYPE_DXVA2, 'dxva2');
          assert.ok((await dxva2.toBuffer(frame, full)).equals(await cpu.toBuffer(frame, full)), 'dxva2 full frame');
          assert.ok((await dxva2.toPng(frame, crop)).equals(await cpu.toPng(frame, crop)), 'dxva2 crop to PNG');
        } finally {
          await close();
        }
      } finally {
        hw.dispose();
      }
    });

    it('writes hardware frames into options.output, with and without a hardware context', skipInCI, async () => {
      const hw = HardwareContext.auto();
      if (!hw) {
        console.log('No hardware acceleration available - skipping HW output buffer test');
        return;
      }

      try {
        const { frame, close } = await firstFrame(hw);
        using gpu = new Scaler({ hardware: hw });
        using cpu = new Scaler();
        try {
          if (!frame.isHwFrame()) {
            return;
          }
          const options = { resize: { width: 320, height: 180 }, format: 'rgb' } as const;
          for (const scaler of [gpu, cpu]) {
            const expected = await scaler.toBuffer(frame, options);
            const output = Buffer.alloc(expected.length + 8, 0xab);
            const got = await scaler.toBuffer(frame, { ...options, output });
            assert.ok(got.buffer === output.buffer && got.byteOffset === output.byteOffset, 'the result is a view of the output');
            assert.ok(got.equals(expected));
            assert.ok(output.subarray(expected.length).every((b) => b === 0xab));
            assert.ok(scaler.toBufferSync(frame, { ...options, output }).buffer === output.buffer, 'the sync variant writes into the output too');
          }
        } finally {
          await close();
        }
      } finally {
        hw.dispose();
      }
    });
  });
});
