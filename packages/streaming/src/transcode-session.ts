import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildTranscodeArgs, PLAYLIST_FILENAME, type HlsOutputOptions } from "./ffmpeg-args.js";
import { FfmpegProgressParser } from "./ffmpeg-progress.js";
import { pathExists } from "./fs.js";
import type { HardwareAccel } from "./hardware-accel/hardware-accel.js";
import type { PlaybackPlan } from "./playback-plan.js";
import { spawnProcess, type ProcessSpawner, type SpawnedProcess } from "./process.js";

export type TranscodeState = "running" | "completed" | "failed" | "stopped";

export interface TranscodeProgress {
  /** Position in the output stream, in seconds (offset by `startTimeSeconds` from the source). */
  readonly outTimeSeconds: number;
  /** Encode speed relative to realtime (2 = twice as fast as playback). */
  readonly speed: number | null;
}

export interface TranscodeResult {
  readonly state: Exclude<TranscodeState, "running">;
  /** ffmpeg's stderr tail when it failed. */
  readonly error: string | null;
}

export interface TranscodeSessionOptions extends HlsOutputOptions {
  readonly accel: HardwareAccel;
  readonly ffmpegPath?: string;
  readonly spawner?: ProcessSpawner;
  /** How long `stop()` waits after SIGTERM before SIGKILL. */
  readonly killTimeoutMs?: number;
  /** Timing and exit facts for diagnosing slow starts; the manager adds which transcode it is. */
  readonly onEvent?: TranscodeEventSink;
}

/** Receives a short message and structured fields, e.g. to hand to a logger. */
export type TranscodeEventSink = (message: string, fields: Record<string, unknown>) => void;

const STDERR_TAIL_BYTES = 4096;

/** One running ffmpeg process writing HLS for one playback plan. */
export class TranscodeSession {
  readonly id = randomUUID();
  readonly playlistPath: string;
  /** Settles when ffmpeg exits, however it exits. Never rejects. */
  readonly done: Promise<TranscodeResult>;

  private currentState: TranscodeState = "running";
  private finalResult: TranscodeResult | null = null;
  private latestProgress: TranscodeProgress = { outTimeSeconds: 0, speed: null };
  private readonly progressListeners = new Set<(progress: TranscodeProgress) => void>();
  private stopRequested = false;
  private stderrTail = "";
  private sawProgress = false;
  /** When ffmpeg was spawned, for measuring how long a start takes. */
  readonly startedAtMs = Date.now();

  constructor(
    private readonly process: SpawnedProcess,
    readonly outputDirectory: string,
    private readonly killTimeoutMs: number,
    private readonly onEvent: TranscodeEventSink = () => {},
  ) {
    this.playlistPath = join(outputDirectory, PLAYLIST_FILENAME);
    const progress = new FfmpegProgressParser(({ outTimeSeconds, speed }) => {
      if (!this.sawProgress) {
        this.sawProgress = true;
        this.onEvent("ffmpeg first progress", { afterMs: Date.now() - this.startedAtMs, outTimeSeconds, speed });
      }
      this.latestProgress = { outTimeSeconds, speed };
      for (const listener of this.progressListeners) listener(this.latestProgress);
    });
    this.process.stdout?.setEncoding("utf8");
    this.process.stdout?.on("data", (chunk: string) => progress.push(chunk));
    this.process.stderr?.setEncoding("utf8");
    this.process.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
    });

    this.done = new Promise((resolve) => {
      const finish = (state: TranscodeResult["state"], error: string | null) => {
        if (this.currentState !== "running") return;
        this.currentState = state;
        this.finalResult = { state, error };
        this.onEvent("ffmpeg exited", {
          state,
          afterMs: Date.now() - this.startedAtMs,
          outTimeSeconds: this.latestProgress.outTimeSeconds,
          stderr: this.stderrTail.trim() || null,
        });
        resolve(this.finalResult);
      };
      this.process.on("error", (error) => finish("failed", error.message));
      this.process.on("exit", (code) => {
        if (this.stopRequested) finish("stopped", null);
        else if (code === 0) finish("completed", null);
        else finish("failed", this.stderrTail.trim() || `ffmpeg exited with code ${code}`);
      });
    });
  }

  get state(): TranscodeState {
    return this.currentState;
  }

  /** How ffmpeg exited, once it has. */
  get result(): TranscodeResult | null {
    return this.finalResult;
  }

  get progress(): TranscodeProgress {
    return this.latestProgress;
  }

  onProgress(listener: (progress: TranscodeProgress) => void): () => void {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  /**
   * Resolves once ffmpeg has written the playlist (i.e. the first segment is ready to
   * serve). Rejects if ffmpeg exits first without producing one, or on timeout.
   */
  async waitForPlaylist(timeoutMs = 30_000, pollMs = 100): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await pathExists(this.playlistPath)) return this.playlistPath;
      if (this.currentState !== "running") {
        const result = await this.done;
        throw new Error(`Transcode ${result.state} before producing a playlist${result.error ? `: ${result.error}` : ""}`);
      }
      if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${this.playlistPath}`);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  /** Asks ffmpeg to finish cleanly (SIGTERM), escalating to SIGKILL if it doesn't. */
  async stop(): Promise<TranscodeResult> {
    if (this.currentState === "running") {
      this.stopRequested = true;
      this.process.kill("SIGTERM");
      const timer = setTimeout(() => this.process.kill("SIGKILL"), this.killTimeoutMs);
      await this.done;
      clearTimeout(timer);
    }
    return this.done;
  }

  /**
   * Kills ffmpeg outright and deletes everything it wrote. Nothing will read the output, so
   * there's no reason to wait out a graceful exit, which subtitle burn-in stretches past 10s
   * while its filter graph drains — that wait would otherwise stall every seek.
   */
  async dispose(): Promise<void> {
    if (this.currentState === "running") {
      this.stopRequested = true;
      this.process.kill("SIGKILL");
      await this.done;
    }
    await rm(this.outputDirectory, { recursive: true, force: true });
  }
}

/** Starts ffmpeg for an HLS plan. Direct-play plans need no session — serve the file. */
export async function startTranscodeSession(
  plan: PlaybackPlan,
  options: TranscodeSessionOptions,
): Promise<TranscodeSession> {
  if (plan.mode === "direct-play") {
    throw new Error("Direct-play plans don't need a transcode session; serve the file directly");
  }
  await mkdir(options.directory, { recursive: true });
  const args = buildTranscodeArgs(plan, options.accel, options);
  const spawner = options.spawner ?? spawnProcess;
  const ffmpeg = options.ffmpegPath ?? "ffmpeg";
  options.onEvent?.("ffmpeg spawned", { command: [ffmpeg, ...args].join(" ") });
  return new TranscodeSession(spawner(ffmpeg, args), options.directory, options.killTimeoutMs ?? 5_000, options.onEvent);
}
