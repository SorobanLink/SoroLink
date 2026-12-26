import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  RunProgressTracker,
  SIGINT_EXIT_CODE,
  formatRunSummary,
  installSigintHandler,
} from "../src/cli.js";

describe("RunProgressTracker", () => {
  it("reports completed and not-started counts", () => {
    const tracker = new RunProgressTracker(5);
    tracker.markCompleted();
    tracker.markCompleted();
    tracker.interrupt();
    expect(tracker.isInterrupted()).toBe(true);
    expect(tracker.summary()).toEqual({ completed: 2, notStarted: 3 });
  });

  it("never reports a negative not-started count", () => {
    const tracker = new RunProgressTracker(2);
    tracker.markCompleted();
    tracker.markCompleted();
    tracker.markCompleted();
    expect(tracker.summary()).toEqual({ completed: 2, notStarted: 0 });
  });
});

describe("formatRunSummary", () => {
  it("formats without exposing secrets, only counts", () => {
    expect(formatRunSummary({ completed: 3, notStarted: 1 })).toBe("Run interrupted: 3 completed, 1 not started.");
  });
});

describe("installSigintHandler", () => {
  it("prints a concise summary and exits with 130 on SIGINT", () => {
    const target = new EventEmitter();
    const tracker = new RunProgressTracker(4);
    tracker.markCompleted();
    const log = vi.fn();
    const exit = vi.fn();

    const before = target.listenerCount("SIGINT");
    const cleanup = installSigintHandler(tracker, { log, exit, signalTarget: target });
    expect(target.listenerCount("SIGINT")).toBe(before + 1);

    target.emit("SIGINT");

    expect(tracker.isInterrupted()).toBe(true);
    expect(log).toHaveBeenCalledWith("Run interrupted: 1 completed, 3 not started.");
    expect(exit).toHaveBeenCalledWith(SIGINT_EXIT_CODE);

    cleanup();
    expect(target.listenerCount("SIGINT")).toBe(before);
  });

  it("does not leak a listener once cleanup runs without an interrupt", () => {
    const target = new EventEmitter();
    const tracker = new RunProgressTracker(1);
    const before = target.listenerCount("SIGINT");
    const cleanup = installSigintHandler(tracker, { signalTarget: target, log: vi.fn(), exit: vi.fn() });
    cleanup();
    expect(target.listenerCount("SIGINT")).toBe(before);
  });

  it("restores process.listenerCount(\"SIGINT\") to its original value against the real process object", () => {
    const tracker = new RunProgressTracker(1);
    const before = process.listenerCount("SIGINT");
    const cleanup = installSigintHandler(tracker, { log: vi.fn(), exit: vi.fn() });
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    cleanup();
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});
