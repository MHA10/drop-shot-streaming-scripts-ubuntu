#!/usr/bin/env node

import * as fs from "fs";
import * as path from "path";
import * as packageJson from "../package.json";
import { Config } from "./infrastructure/config/Config";
import { FileSystemStreamRepository } from "./infrastructure/repositories/FileSystemStreamRepository";
import { NodeFFmpegService } from "./infrastructure/services/NodeFFmpegService";
import { NodeSSEService } from "./infrastructure/services/NodeSSEService";
import { AdDownloaderService } from "./infrastructure/services/AdDownloaderService";
import { AdRotationRegistry } from "./infrastructure/services/AdRotator";
import { StartStreamUseCase } from "./application/use-cases/StartStreamUseCase";
import { StopStreamUseCase } from "./application/use-cases/StopStreamUseCase";
import { StreamManagerService } from "./application/services/StreamManagerService";
import { HttpClient } from "./application/services/HttpClient";
import { ScoreboardNamesForwarder } from "./application/services/ScoreboardNamesForwarder";
import { RemoteLogger } from "./infrastructure/logging/RemoteLogger";
import { SupabaseService } from "./infrastructure/services/SupabaseService";
import { SupabaseListener } from "./infrastructure/listeners/SupabaseListener";
import { SerialHighlightListener } from "./infrastructure/services/SerialHighlightListener";
import { HighlightBufferRegistry } from "./infrastructure/services/HighlightBufferRegistry";
import { HighlightExtractorService } from "./infrastructure/services/HighlightExtractorService";
import { HighlightRendererService } from "./infrastructure/services/HighlightRendererService";
import { NullBallReframer } from "./infrastructure/services/NullBallReframer";
import { PythonBallReframer } from "./infrastructure/services/PythonBallReframer";
import { YouTubeUploadService } from "./infrastructure/services/YouTubeUploadService";
import { PendingReelUploads } from "./infrastructure/services/PendingReelUploads";
import { resolveButtonCourt } from "./infrastructure/utils/buttonCourtMap";
import {
  HighlightPressScheduler,
  ReelReason,
} from "./application/services/HighlightPressScheduler";
import {
  CaptureHighlightResult,
  CaptureHighlightUseCase,
} from "./application/use-cases/CaptureHighlightUseCase";
import { ParkedReels } from "./infrastructure/services/ParkedReels";
import { ParkedReelWorker } from "./application/services/ParkedReelWorker";
import { VideoEncoding } from "./infrastructure/utils/videoEncoding";

// A parked reel is cut after its stream has ended, so nothing is waiting on it
// live; give its extraction far longer than the live 2-minute limit.
const PARKED_EXTRACT_TIMEOUT_MS = 15 * 60_000;
import { redactSecrets } from "./infrastructure/utils/redact";

class Application {
  private streamManager?: StreamManagerService;
  private supabaseListener?: SupabaseListener;
  private highlightSignalSource?: SerialHighlightListener;
  private readonly adRotationRegistry = new AdRotationRegistry();
  private readonly highlightBufferRegistry = new HighlightBufferRegistry();
  private readonly logger = new RemoteLogger(
    {
      ...Config.getInstance().get().remoteLogging,
      baseUrl: Config.getInstance().get().server.baseUrl,
      streamingApiKey: Config.getInstance().get().server.streamingApiKey,
    },
    "debug"
  );
  private readonly httpClient = new HttpClient();
  /** Last state forwarded per court, to suppress redundant identical writes. */
  private readonly lastScoreByCourt = new Map<string, string>();
  /** Courts the backend has rejected, so we stop retrying them every packet. */
  private readonly rejectedScoreCourts = new Set<string>();

  /**
   * Forward score packets from the court hardware to the backend, which writes
   * them to Supabase — the single source of truth the scorecard overlay already
   * reads. The streamer is a bridge here, not a second source.
   *
   * ── WHY THE DEDUPE AND THE REJECT-SET ──
   * At a multi-court venue this ESP32 also relays the NEIGHBOURING court's
   * traffic (shared mesh credentials; the firmware does no filtering). We can't
   * filter locally — we don't know which courts belong to this ground — so the
   * backend validates it. But an un-suppressed reject would then POST and 400
   * on every packet from that court, forever. First rejection is logged, then
   * that court is dropped silently.
   *
   * ── LOGGING (Hassan 2026-11-30) ──
   * Every forward that reaches the backend is logged with its answer and time
   * ("Score forwarded"), so a score that the board sent but the stream never
   * showed can be followed: board -> "ESP32 score received" (serial reader) ->
   * "Score forwarded" -> Supabase -> the overlay. Only changes are forwarded, so
   * this is one line per point, not one per resend.
   *
   * ── DO NOT ──
   * - Do NOT throw from here. A scoring failure must never disturb the live
   *   stream; every path swallows and logs.
   */
  private wireScoreForwarding(groundId: string): void {
    if (!this.highlightSignalSource) return;
    this.logger.info("ESP32 score forwarding enabled", { groundId });

    this.highlightSignalSource.onScore(async (score) => {
      // outside the try: a rejected request logs its time too
      const sentAt = Date.now();
      try {
        if (this.rejectedScoreCourts.has(score.courtId)) return;

        // Absolute state — identical repeats carry no information.
        const fingerprint = JSON.stringify([
          score.mode,
          score.scoreA,
          score.scoreB,
          score.gamesA,
          score.gamesB,
        ]);
        if (this.lastScoreByCourt.get(score.courtId) === fingerprint) return;

        // Firmware mode -> the backend's enum. Unknown/absent is omitted so the
        // existing row keeps its mode rather than being forced to a guess.
        const mode =
          score.mode === "AMER"
            ? "americano"
            : score.mode === "TENNIS"
              ? "standard"
              : undefined;

        const res = await this.httpClient.postScoreboard(groundId, score.courtId, {
          mode,
          // A -> red (left/top), B -> blue (right/bottom), matching the overlay.
          redScore: score.scoreA,
          blueScore: score.scoreB,
          redGames: score.gamesA,
          blueGames: score.gamesB,
        });

        if (res.ok) {
          this.lastScoreByCourt.set(score.courtId, fingerprint);
          this.logger.info("Score forwarded", {
            courtId: score.courtId,
            mode,
            redScore: score.scoreA,
            blueScore: score.scoreB,
            redGames: score.gamesA,
            blueGames: score.gamesB,
            status: res.status,
            ms: Date.now() - sentAt,
          });
          return;
        }

        // 400/404 = this court isn't ours (mesh bleed from another ground).
        // Expected at shared venues; log once, then ignore that court.
        if (res.status === 400 || res.status === 404) {
          this.rejectedScoreCourts.add(score.courtId);
          this.logger.info(
            "Ignoring score for a court the backend does not recognise for this ground",
            { courtId: score.courtId, status: res.status }
          );
          return;
        }
        this.logger.warn("Score forward failed", {
          courtId: score.courtId,
          status: res.status,
          ms: Date.now() - sentAt,
        });
      } catch (error) {
        this.logger.warn("Score forward errored", {
          courtId: score.courtId,
          error: error instanceof Error ? error.message : String(error),
          ms: Date.now() - sentAt,
        });
      }
    });
  }

  public async start(): Promise<void> {
    try {

      
      this.logger.info("Starting Streamer Node Application");
      this.logger.info(`Current version: ${packageJson.version}`);

      // Initialize configuration
      const config = Config.getInstance();
      // Masked: this line lands in every box's PM2 log files on every start.
      this.logger.info("Configuration loaded", {
        config: redactSecrets(config.get()),
      });

      // Initialize dependencies
      const streamRepository = new FileSystemStreamRepository(
        config.get().stream.persistentStateDir,
        this.logger
      );
      // Hardware (Quick Sync) or software encoding, decided once by a test
      // encode. Awaited here so recovered streams already use the result.
      const videoEncoding = new VideoEncoding(
        config.get().stream.hwAccel,
        config.get().stream.hwDevice,
        this.logger
      );
      await videoEncoding.init();
      const ffmpegService = new NodeFFmpegService(this.logger, config, videoEncoding);
      const sseService = new NodeSSEService(this.logger);
      const adDownloader = new AdDownloaderService(this.logger);

      // Highlight hardware detector. Started once at boot (tied to the physical
      // USB device, not any one stream). Its isDevicePresent() drives automatic
      // per-box enablement of the highlight buffer inside StartStreamUseCase —
      // a box with no ESP32 attached simply never records highlights.
      // Highlight capture subsystem — wired up ONLY when enabled, so a box with
      // highlights off has ZERO new runtime behavior (no serial port opened, no
      // capture pipeline, no logs). When on, enablement is still gated further
      // by ESP32 presence inside StartStreamUseCase.
      const highlightConfig = config.get().highlight;
      const esp32Config = config.get().esp32;

      // ONE device, ONE reader. The ESP32 carries both the highlight button and
      // the score packets, and a serial port can only be held by one consumer —
      // so the listener is opened when ANY feature is on, and each subscribes
      // to the events it cares about. With all off, nothing is opened at all
      // and the box has zero new runtime behaviour.
      if (
        highlightConfig.enabled ||
        esp32Config.scoreForwardingEnabled ||
        esp32Config.sendNamesEnabled
      ) {
        this.highlightSignalSource = new SerialHighlightListener(
          highlightConfig.serialPortPath,
          highlightConfig.serialBaudRate,
          this.logger,
          highlightConfig.forcePresent,
          highlightConfig.triggerFile
        );
        this.highlightSignalSource.start();

        if (esp32Config.scoreForwardingEnabled) {
          this.wireScoreForwarding(config.get().groundInfo.groundId);
        }
      }

      if (highlightConfig.enabled && this.highlightSignalSource) {

        // Capture pipeline: signal → cut window → (reframe) → overlay logos.
        const highlightExtractor = new HighlightExtractorService(
          highlightConfig.outputDir,
          this.logger,
          videoEncoding
        );
        // Ball-tracking reframer: real Python/OpenCV impl only when enabled,
        // else a no-op (full-frame). Off by default until tuned on real footage.
        const ballReframer = highlightConfig.ballTracking.enabled
          ? new PythonBallReframer(
              highlightConfig.reelAspect,
              this.logger,
              undefined,
              highlightConfig.ballTracking.courtRoi,
              highlightConfig.ballTracking.courtRoiByCourt
            )
          : new NullBallReframer();
        const highlightRenderer = new HighlightRendererService(
          path.resolve("./public/ds.png"),
          path.resolve(config.get().images.clientPath),
          this.logger,
          highlightConfig.clientLogoScale,
          highlightConfig.clientLogoOpacity,
          videoEncoding
        );
        // Footage for presses whose reel can't be made live waits here.
        const parkedReels = new ParkedReels(highlightConfig.outputDir, this.logger);
        const captureHighlightUseCase = new CaptureHighlightUseCase(
          this.highlightBufferRegistry,
          highlightExtractor,
          ballReframer,
          highlightRenderer,
          this.logger,
          parkedReels
        );
        // Optional YouTube upload of the finished reel. Only built when enabled
        // AND a streaming key is configured; otherwise reels stay on disk only.
        const serverCfg = config.get().server;
        const highlightUploader =
          highlightConfig.uploadEnabled && serverCfg.streamingApiKey
            ? new YouTubeUploadService(
                serverCfg.baseUrl,
                config.get().groundInfo.groundId,
                serverCfg.streamingApiKey,
                this.logger
              )
            : null;
        // Reels whose upload failed are parked beside the mp4 and retried
        // until the venue's link is back. Starting it also sweeps the output
        // dir, which is what collects reels stranded by a PREVIOUS run — the
        // usual way a bad connection recovers is overnight, long after the
        // process that failed has been restarted.
        const pendingReelUploads = highlightUploader
          ? new PendingReelUploads(
              highlightConfig.outputDir,
              highlightUploader,
              this.logger,
              highlightConfig.uploadRetrySec,
              highlightConfig.deleteAfterUpload
            )
          : null;
        pendingReelUploads?.start();
        // Makes one reel: the window ending at `pressAtMs`, then the upload.
        // Called by the press scheduler, either for a click or for a chained
        // follow-up reel. The court is looked up again here because a booked
        // follow-up runs ~30s after the click, and the stream may have stopped.
        // Hands a finished reel to the uploader (or says why it won't).
        // Shared by live reels and parked reels made after their stream ended.
        const deliverReel = async (
          courtId: string,
          streamKey: string,
          result: CaptureHighlightResult
        ): Promise<void> => {
          // Upload is a best-effort, additive step: it runs only on a
          // successful capture and its failure never affects the on-disk reel
          // (the uploader is fully fail-soft). streamKey is required by the
          // backend to resolve the video's privacy.
          if (highlightUploader) {
            const uploadRequest = {
              filePath: result.finalPath,
              courtId: courtId,
              streamKey: streamKey,
              title: `DropShot highlight — ${courtId}`,
              preferShort: true,
            };
            // Queue BEFORE attempting, not after failing. If the process
            // dies mid-transfer there is otherwise a finished reel on disk
            // with nothing recording that it still owes an upload.
            pendingReelUploads?.enqueue(uploadRequest);
            const videoId = await highlightUploader.upload(uploadRequest);
            // Only a real videoId clears the queue. A failure leaves the
            // entry in place and the retry loop takes it from here, for as
            // long as it takes.
            if (videoId) pendingReelUploads?.resolve(uploadRequest.filePath);
            // Reclaim the disk once YouTube has CONFIRMED the video. Gated on
            // a real videoId, never on "we tried": a failed upload keeps the
            // file so the reel still exists somewhere. Unlink failure is
            // logged and ignored — it must not fail the capture.
            if (videoId && highlightConfig.deleteAfterUpload) {
              fs.unlink(result.finalPath, (err) => {
                if (err) {
                  this.logger.warn("Could not delete reel after upload", {
                    courtId: courtId,
                    filePath: result.finalPath,
                    error: err.message,
                  });
                } else {
                  this.logger.info("Local reel deleted after upload", {
                    courtId: courtId,
                    filePath: result.finalPath,
                    videoId,
                  });
                }
              });
            }
          } else {
            // Say WHY there was no upload. Without this the capture simply
            // ends and a disabled uploader is indistinguishable from a broken
            // one — you cannot tell from the logs that anything was meant to
            // happen at all.
            this.logger.info("Reel upload skipped (not configured)", {
              courtId: courtId,
              finalPath: result.finalPath,
              reason: !highlightConfig.uploadEnabled
                ? "HIGHLIGHT_UPLOAD_ENABLED is not true"
                : "STREAMING_API_KEY is not set",
            });
          }
        };

        const makeReel = async (courtId: string, pressAtMs: number, reason: ReelReason) => {
          try {
            const running = await streamRepository.findRunning();
            const court = running.find((s) => s.courtId === courtId);
            if (!court) {
              this.logger.warn("Highlight reel skipped: court is no longer streaming", {
                courtId,
                reason,
              });
              return;
            }
            if (reason === "chained") {
              this.logger.info("Highlight follow-up reel starting", {
                courtId,
                pressAtMs,
              });
            }
            const result = await captureHighlightUseCase.execute({
              courtId: court.courtId,
              receivedAtMs: pressAtMs,
              streamKey: court.streamKey,
            });
            if (result) await deliverReel(court.courtId, court.streamKey, result);
          } catch (error) {
            this.logger.error("Highlight capture handler failed", {
              courtId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        };

        // Reels whose footage was parked (the box was too busy to cut them
        // live) are made once THAT court's stream has stopped; other courts
        // may still be live. See ParkedReelWorker.
        const parkedReelWorker = new ParkedReelWorker({
          store: parkedReels,
          runningCourtIds: async () =>
            (await streamRepository.findRunning()).map((s) => s.courtId),
          makeReel: async (parked) => {
            const result = await captureHighlightUseCase.processParked(
              parked,
              PARKED_EXTRACT_TIMEOUT_MS
            );
            if (!result) return false;
            if (parked.job.streamKey) {
              await deliverReel(parked.job.courtId, parked.job.streamKey, result);
            } else {
              this.logger.warn("Parked reel made but has no stream key to upload with; kept on disk", {
                courtId: parked.job.courtId,
                finalPath: result.finalPath,
              });
            }
            return true;
          },
          logger: this.logger,
        });
        parkedReelWorker.start();

        // Which clicks become reels: one reel per click, at most one booked
        // follow-up reel per 30s, bounces dropped. See HighlightPressScheduler.
        const pressScheduler = new HighlightPressScheduler({
          reelSpanMs:
            (highlightConfig.preRollSec + highlightConfig.postRollSec) * 1000,
          dedupeMs: highlightConfig.pressDedupeSec * 1000,
          makeReel: (courtId, pressAtMs, reason) => {
            void makeReel(courtId, pressAtMs, reason);
          },
          logger: this.logger,
        });

        // Route a highlight to the court the press actually came from.
        //
        // COURT FILTERING IS LOAD-BEARING, not a nicety: every unit ships with
        // the same mesh credentials, so at a venue with two courts in WiFi
        // range this box's ESP32 relays the neighbouring court's button presses
        // verbatim. Taking `running[0]` unconditionally would cut a clip from
        // the wrong court's stream with nothing in the logs to explain it.
        // A signal with no courtId is a debug trigger (force/trigger-file) and
        // falls back to the single running stream.
        //
        // Routing happens BEFORE the scheduler, so a neighbouring court's press
        // never uses up this court's 30s period.
        //
        // A button mounted on the wrong court is corrected first
        // (HIGHLIGHT_BUTTON_COURT_MAP), so routing and everything after it only
        // ever see the court the press really came from.
        this.highlightSignalSource.onHighlight(async ({ receivedAtMs, courtId: sentCourtId }) => {
          const courtId = sentCourtId
            ? resolveButtonCourt(highlightConfig.buttonCourtMap, sentCourtId)
            : undefined;
          if (courtId !== sentCourtId) {
            this.logger.info("Highlight press remapped to the court its button is mounted on", {
              sentCourtId,
              courtId,
            });
          }
          try {
            const running = await streamRepository.findRunning();
            if (running.length === 0) {
              this.logger.warn("Highlight signal ignored: no running stream", {
                courtId,
              });
              return;
            }
            const court = courtId
              ? running.find((s) => s.courtId === courtId)
              : running[0];
            if (!court) {
              // Almost always a neighbouring court's press bleeding over the
              // shared mesh — expected at multi-court venues, not an error.
              this.logger.info(
                "Highlight signal ignored: press is for another court",
                { pressCourtId: courtId, running: running.map((s) => s.courtId) }
              );
              return;
            }
            pressScheduler.press(court.courtId, receivedAtMs);
          } catch (error) {
            this.logger.error("Highlight capture handler failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
      }

      // Initialize use cases
      const startStreamUseCase = new StartStreamUseCase(
        streamRepository,
        ffmpegService,
        this.logger,
        this.httpClient,
        adDownloader,
        this.adRotationRegistry,
        this.highlightBufferRegistry,
        this.highlightSignalSource
      );

      const stopStreamUseCase = new StopStreamUseCase(
        streamRepository,
        ffmpegService,
        this.logger,
        this.adRotationRegistry,
        this.highlightBufferRegistry
      );

      // Initialize Supabase Listener (if enabled)
      const supabaseConfig = config.get().supabase;
      let supabaseListener: SupabaseListener | undefined;

      if (supabaseConfig.enabled) {
        this.logger.info("Initializing Supabase services...");
        
        SupabaseService.initialize(
          supabaseConfig.url,
          supabaseConfig.anonKey,
          supabaseConfig.enabled
        );

        supabaseListener = new SupabaseListener(
          supabaseConfig.channelName,
          supabaseConfig.tableName
        );
        this.logger.info("SupabaseListener initialized");

        // Team names → physical scoreboard. Rides the existing per-court
        // subscription, so names flow only while that court's stream runs with
        // the scorecard on — the same condition as the overlay.
        if (config.get().esp32.sendNamesEnabled && this.highlightSignalSource) {
          const namesForwarder = new ScoreboardNamesForwarder(
            this.highlightSignalSource,
            this.logger
          );
          supabaseListener.onTeamNames((courtId, red, blue) =>
            namesForwarder.handle(courtId, red, blue)
          );
          supabaseListener.onCourtEnded((courtId) => namesForwarder.end(courtId));
          // Confirm-and-resend: the board's own report confirms a send; traffic
          // from the court's scoreboard is when an unconfirmed one is retried.
          this.highlightSignalSource.onNamesConfirmed((courtId, a, b) =>
            namesForwarder.onConfirmed(courtId, a, b)
          );
          this.highlightSignalSource.onCourtTraffic((courtId) =>
            namesForwarder.onCourtTraffic(courtId)
          );
          this.logger.info("Scoreboard names forwarding enabled");
        }
      } else {
        this.logger.info("Supabase is disabled via configuration");
      }

      // Initialize stream manager
      this.streamManager = new StreamManagerService(
        streamRepository,
        ffmpegService,
        sseService,
        startStreamUseCase,
        stopStreamUseCase,
        this.logger,
        config,
        this.httpClient,
        supabaseListener
      );

      // Start the stream manager
      await this.streamManager.start();

      this.logger.info("Streamer Node Application started successfully");

      // Setup graceful shutdown
      this.setupGracefulShutdown();
    } catch (error) {
      this.logger.error("Failed to start application", {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    }
  }

  private setupGracefulShutdown(): void {
    const shutdown = async (signal: string) => {
      this.logger.info(`Received ${signal}, shutting down gracefully`);

      try {
        // Stop all ad rotation timers before tearing down streams.
        this.adRotationRegistry.stopAll();
        // Stop all highlight buffer retention sweeps.
        this.highlightBufferRegistry.stopAll();
        if (this.streamManager) {
          await this.streamManager.stop();
        }
        if (this.supabaseListener) { // Keep this just in case, though StreamManager handles unsub
          await this.supabaseListener.stop();
        }
        if (this.highlightSignalSource) {
          this.highlightSignalSource.stop();
        }
        this.logger.info("Application shutdown completed");
        process.exit(0);
      } catch (error) {
        this.logger.error("Error during shutdown", {
          error: error instanceof Error ? error.message : String(error),
        });
        process.exit(1);
      }
    };

    // Handle different shutdown signals
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGUSR2", () => shutdown("SIGUSR2")); // nodemon restart

    // Handle uncaught exceptions
    process.on("uncaughtException", (error) => {
      this.logger.error("Uncaught exception", { error: error.message });
      process.exit(1);
    });

    process.on("unhandledRejection", (reason) => {
      this.logger.error("Unhandled rejection", { reason });
      process.exit(1);
    });
  }
}

// Start the application
const app = new Application();
app.start().catch((error) => {
  console.error("Failed to start application:", error);
  process.exit(1);
});
