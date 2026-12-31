import * as fs from "fs";
import * as path from "path";
import { Config } from "../../infrastructure/config/Config";
import { HighlightBufferRegistry } from "../../infrastructure/services/HighlightBufferRegistry";
import { HighlightExtractorService } from "../../infrastructure/services/HighlightExtractorService";
import { HighlightRendererService } from "../../infrastructure/services/HighlightRendererService";
import { BallReframer } from "../../domain/services/BallReframer";
import { ResourceSampler } from "../../infrastructure/utils/ResourceSampler";
import { ParkedReel, ParkedReels } from "../../infrastructure/services/ParkedReels";
import { SegmentRecord } from "../../infrastructure/services/HighlightBufferManager";
import { Logger } from "../interfaces/Logger";

export interface CaptureHighlightRequest {
  courtId: string;
  receivedAtMs: number;
  /** Kept with parked footage so a deferred reel can still be uploaded. */
  streamKey?: string;
}

export interface CaptureHighlightResult {
  finalPath: string;
  reframed: boolean;
  branded: boolean;
}

/**
 * Turns a highlight signal into a clip cut from that court's rolling buffer.
 *
 * ── IN SIMPLE WORDS ──
 * Someone pressed the highlight button. The exciting moment already happened a
 * moment ago, so we look back into the continuously-recorded buffer, wait just
 * long enough for the few seconds AFTER the moment to also be recorded, then
 * cut out the window around it as a clip.
 *
 * ── BUSINESS RULES ──
 * - The signal arrives LATE (mesh/transport delay), so the true moment is
 *   estimated as receipt time minus `lagMarginSec`. The window is
 *   [event - preRollSec, event + postRollSec] (mostly before the press, since
 *   people react after seeing the moment).
 * - We must wait until the post-roll footage physically exists in the buffer
 *   (the trailing segment has rolled over and flushed) before extracting.
 * - A window with missing footage (short edges, or holes over 1 s) still keeps
 *   what there is: the reel comes out shorter instead of not at all. A stream
 *   below real time always leaves such holes, and before this every press on
 *   that court was dropped before its footage was parked (Padel One, 21 Dec
 *   2026; decided by Hamza, 21 Dec 2026).
 * - But at least `MIN_FOOTAGE_SEC` of the window must exist. Less is not a
 *   highlight (a press seconds after a stream starts, or the tail of a stream
 *   that died), and a clip of a fraction of a second would otherwise be
 *   uploaded and its footage deleted (code review, 21 Dec 2026).
 *
 * ── WHY IT'S BUILT THIS WAY (change at your peril) ──
 * - No buffer for the court, or under MIN_FOOTAGE_SEC of footage in the
 *   window: logged, returns null. An extraction that fails returns null; one
 *   that throws is passed to main.ts's handler, which logs it. Either way the
 *   live stream is never touched, and the parked footage is released first.
 *
 * - The window's segments are PARKED (ParkedReels) before anything heavy
 *   runs. If the reel can't be made now, typically because live streams have
 *   the CPU, the footage survives the buffer's ~45 s retention and the reel is
 *   made after that court's stream ends (ParkedReelWorker → processParked).
 *
 * ── DO NOT ──
 * - Do NOT extract before the flush wait, or the trailing segment may be
 *   missing/partial and the clip will be short.
 */
/** Footage a window needs before it is worth a reel (of the usual 30 s). */
export const MIN_FOOTAGE_SEC = 10;

export class CaptureHighlightUseCase {
  private readonly config = Config.getInstance().get();

  constructor(
    private readonly highlightBufferRegistry: HighlightBufferRegistry,
    private readonly extractor: HighlightExtractorService,
    private readonly reframer: BallReframer,
    private readonly renderer: HighlightRendererService,
    private readonly logger: Logger,
    private readonly parkedReels: ParkedReels | null = null
  ) {}

  /**
   * Make the reel for footage parked earlier. Returns null on failure; the
   * caller decides whether to keep or drop the parked footage.
   */
  public async processParked(
    parked: ParkedReel,
    extractTimeoutMs: number
  ): Promise<CaptureHighlightResult | null> {
    const { courtId, windowStartMs, windowEndMs } = parked.job;
    this.logger.info("Making a parked highlight reel", {
      courtId,
      windowStartMs,
      windowEndMs,
      attempt: parked.job.attempts + 1,
    });
    const sampler = new ResourceSampler();
    sampler.start();
    try {
      return await this.produce(
        courtId,
        this.parkedReels!.segmentsOf(parked),
        windowStartMs,
        windowEndMs,
        extractTimeoutMs
      );
    } finally {
      this.logger.info("Highlight resource usage", { courtId, parked: true, ...sampler.stop() });
    }
  }

  public async execute(
    request: CaptureHighlightRequest
  ): Promise<CaptureHighlightResult | null> {
    const { preRollSec, postRollSec, lagMarginSec } = this.config.highlight;

    const estimatedEventMs = request.receivedAtMs - lagMarginSec * 1000;
    const windowStartMs = estimatedEventMs - preRollSec * 1000;
    const windowEndMs = estimatedEventMs + postRollSec * 1000;

    this.logger.info("Highlight capture starting", {
      courtId: request.courtId,
      receivedAtMs: request.receivedAtMs,
      estimatedEventMs,
      windowStartMs,
      windowEndMs,
    });

    // Sample box CPU/memory across the whole capture so every reel logs what it
    // cost the streamer (extract + reframe + render are CPU-heavy). Logged in
    // the finally below so the stats appear even on an abort/failure path.
    const sampler = new ResourceSampler();
    sampler.start();
    try {
      return await this.runCapture(request, windowStartMs, windowEndMs);
    } finally {
      const usage = sampler.stop();
      this.logger.info("Highlight resource usage", {
        courtId: request.courtId,
        ...usage,
      });
    }
  }

  private async runCapture(
    request: CaptureHighlightRequest,
    windowStartMs: number,
    windowEndMs: number
  ): Promise<CaptureHighlightResult | null> {
    const { bufferSegmentSec } = this.config.highlight;

    // Wait until the post-roll footage exists: the segment containing windowEnd
    // is only finalized once the muxer rolls to the next one (~bufferSegmentSec
    // later), so wait to windowEnd + one segment + a small margin.
    const flushSafetyMs = (bufferSegmentSec + 1) * 1000;
    const waitMs = windowEndMs + flushSafetyMs - Date.now();
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    const manager = this.highlightBufferRegistry.get(request.courtId);
    if (!manager) {
      this.logger.warn("Highlight capture aborted: no active buffer for court", {
        courtId: request.courtId,
      });
      return null;
    }

    let segments = manager.getSegmentsInWindow(windowStartMs, windowEndMs);
    if (!segments) {
      // Keep what there is: a shorter reel beats a lost press.
      const partial = manager.getSegmentsOverlapping(windowStartMs, windowEndMs);
      const coveredSec = partial.reduce(
        (sum, s) =>
          sum + Math.max(0, Math.min(s.endMs, windowEndMs) - Math.max(s.startMs, windowStartMs)) / 1000,
        0
      );
      if (coveredSec < MIN_FOOTAGE_SEC) {
        this.logger.warn(
          "Highlight capture aborted: too little buffer footage in the window",
          { courtId: request.courtId, windowStartMs, windowEndMs, coveredSec, minSec: MIN_FOOTAGE_SEC }
        );
        return null;
      }
      this.logger.warn(
        "Highlight window is missing some footage; keeping what there is, the reel will be shorter",
        {
          courtId: request.courtId,
          windowStartMs,
          windowEndMs,
          segments: partial.length,
          haveFromMs: partial[0].startMs,
          haveToMs: partial[partial.length - 1].endMs,
        }
      );
      segments = partial;
    }

    // Keep the footage first, so a failure below costs time, not the reel.
    const parked =
      this.parkedReels?.park(
        request.courtId,
        request.streamKey,
        segments,
        windowStartMs,
        windowEndMs
      ) ?? null;

    let result: CaptureHighlightResult | null = null;
    try {
      result = await this.produce(
        request.courtId,
        parked ? this.parkedReels!.segmentsOf(parked) : segments,
        windowStartMs,
        windowEndMs
      );
    } finally {
      // Always end the live attempt's hold on the folder, even on a throw, or
      // the worker would never see it and the press would be lost.
      if (parked) {
        if (result) {
          this.parkedReels!.remove(parked);
        } else {
          this.parkedReels!.release(parked);
          this.logger.info(
            "Highlight footage kept; the reel will be made after this court's stream ends",
            { courtId: request.courtId, parkedDir: parked.dir }
          );
        }
      }
    }
    return result;
  }

  /** Extract → reframe → brand. Null if no clip could be cut. */
  private async produce(
    courtId: string,
    segments: SegmentRecord[],
    windowStartMs: number,
    windowEndMs: number,
    extractTimeoutMs?: number
  ): Promise<CaptureHighlightResult | null> {
    const request = { courtId };
    const rawClipPath = await this.extractor.extractWindow(
      segments,
      windowStartMs,
      windowEndMs,
      courtId,
      extractTimeoutMs
    );
    if (!rawClipPath) {
      this.logger.warn("Highlight capture failed: extraction produced no clip", {
        courtId,
      });
      return null;
    }

    // Ball-tracking reframe (off by default → null → full frame). Any failure
    // falls back to the raw full-frame clip so a highlight is never lost.
    const reframed = await this.reframer.reframe(rawClipPath, request.courtId);
    const source = reframed ?? rawClipPath;

    // Overlay logos → final reel.
    const dir = path.dirname(rawClipPath);
    const base = path.basename(rawClipPath, path.extname(rawClipPath));
    const reelPath = path.join(dir, `reel-${base}.mp4`);
    const rendered = await this.renderer.render(source, reelPath, request.courtId);

    // On render failure fall back to the RAW full-frame clip (always valid via
    // the extractor's atomic write), not to `source` — if the logo overlay
    // failed on the reframed clip, the reframed clip is the less-trusted input.
    const finalPath = rendered ?? rawClipPath;

    // Clean up intermediates that aren't the deliverable, so the output dir
    // doesn't accumulate raw/reframed files alongside every reel.
    for (const intermediate of [rawClipPath, reframed]) {
      if (intermediate && intermediate !== finalPath && fs.existsSync(intermediate)) {
        fs.unlink(intermediate, () => {});
      }
    }

    this.logger.info("Highlight captured", {
      courtId: request.courtId,
      finalPath,
      reframed: reframed !== null,
      branded: rendered !== null,
      windowStartMs,
      windowEndMs,
    });

    return {
      finalPath,
      reframed: reframed !== null,
      branded: rendered !== null,
    };
  }
}
