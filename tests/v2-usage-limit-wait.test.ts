// A spent Z.ai allowance must pause a Build, not end it (live evidence
// 2026-11-28, Build 906bee2c: HTTP 429 "Usage limit reached for 5 hour" on
// the first photo-catalog call became a FAILED Build ~50 minutes later).
import { describe, expect, it } from "vitest";
import { isZaiUsageLimitError, ZaiCodingPlanTransportError } from "../src/lib/zai-coding-plan";
import { runStageStep, USAGE_LIMIT_MAX_WAITS, USAGE_LIMIT_WAIT_SECONDS } from "../src/workflows/website-build-workflow";

const transport = (httpStatus: number, snippet: string) =>
  new ZaiCodingPlanTransportError("simple-photo-catalog#1", [
    { attempt: 1, kind: "http_status", httpStatus, durationMs: 900, snippet },
  ]);
const usageLimit = () => transport(429, "Usage limit reached for 5 hour. Your limit will reset at 2026-11-28 18:00:00");

function fakeStep() {
  const steps: string[] = [];
  const sleeps: string[] = [];
  return {
    steps,
    sleeps,
    step: {
      do: async (name: string, _config: unknown, fn?: () => Promise<unknown>) => {
        steps.push(name);
        return (fn ?? (_config as () => Promise<unknown>))();
      },
      sleep: async (_name: string, duration: string) => {
        sleeps.push(duration);
      },
    } as never,
  };
}

describe("isZaiUsageLimitError", () => {
  it("matches only a 429 that names a usage limit", () => {
    expect(isZaiUsageLimitError(usageLimit())).toBe(true);
    expect(isZaiUsageLimitError(transport(429, "Weekly/Monthly Limit Exhausted"))).toBe(true);
    expect(isZaiUsageLimitError(transport(429, "Rate limit reached for requests"))).toBe(false);
    expect(isZaiUsageLimitError(transport(500, "Usage limit reached"))).toBe(false);
    expect(isZaiUsageLimitError(new Error("429 Usage limit reached"))).toBe(false);
  });
});

describe("runStageStep", () => {
  it("sleeps through a usage limit and then completes the same stage", async () => {
    const fake = fakeStep();
    const notes: number[] = [];
    let calls = 0;
    const result = await runStageStep(
      fake.step,
      "simple: photo catalog",
      async () => {
        calls += 1;
        if (calls <= 2) throw usageLimit();
        return "done";
      },
      async (_message, waitNumber) => {
        notes.push(waitNumber);
      }
    );
    expect(result).toBe("done");
    expect(fake.sleeps).toEqual([`${USAGE_LIMIT_WAIT_SECONDS} seconds`, `${USAGE_LIMIT_WAIT_SECONDS} seconds`]);
    expect(notes).toEqual([1, 2]);
    expect(fake.steps[0]).toBe("simple: photo catalog");
    expect(new Set(fake.steps).size).toBe(fake.steps.length);
  });

  it("stops waiting after the bound and surfaces the provider error", async () => {
    const fake = fakeStep();
    await expect(
      runStageStep(fake.step, "stage", async () => {
        throw usageLimit();
      })
    ).rejects.toThrow(/Usage limit reached/);
    expect(fake.sleeps).toHaveLength(USAGE_LIMIT_MAX_WAITS);
  });

  it("leaves every other failure to the ordinary retry policy", async () => {
    const fake = fakeStep();
    await expect(
      runStageStep(fake.step, "stage", async () => {
        throw transport(429, "Rate limit reached for requests");
      })
    ).rejects.toThrow(/Rate limit/);
    expect(fake.sleeps).toHaveLength(0);
  });
});
