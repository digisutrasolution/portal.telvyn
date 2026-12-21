import { describe, expect, it } from "vitest";
import { ApiEnvSchema } from "./api-env";
import { MAX_ESTIMATE_WINDOW_SECONDS, parseRatingAdmissionConfig } from "./rating-admission-config";

describe("RATING_ADMISSION_MODE (Step 14 slice 4)", () => {
  it("defaults to off with no window (unset or empty)", () => {
    expect(parseRatingAdmissionConfig({})).toEqual({ mode: "off", estimateWindowSeconds: null });
    expect(parseRatingAdmissionConfig({ RATING_ADMISSION_MODE: "", RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS: "" })).toEqual({
      mode: "off",
      estimateWindowSeconds: null,
    });
  });

  it.each(["off", "shadow", "enforce"] as const)("accepts %s", (mode) => {
    expect(parseRatingAdmissionConfig({ RATING_ADMISSION_MODE: mode }).mode).toBe(mode);
  });

  it.each(["OFF", "Enforce", "on", "true", "1", "shadow "])("refuses the unknown value %j (boot failure)", (v) => {
    expect(() => parseRatingAdmissionConfig({ RATING_ADMISSION_MODE: v })).toThrow();
  });

  it("validates the window as a positive integer no longer than the fraud hold TTL (SYNTHETIC values)", () => {
    expect(parseRatingAdmissionConfig({ RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS: "60" }).estimateWindowSeconds).toBe(60);
    for (const v of ["0", "-5", "1.5", "abc", String(MAX_ESTIMATE_WINDOW_SECONDS + 1)]) {
      expect(() => parseRatingAdmissionConfig({ RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS: v })).toThrow();
    }
  });

  it("is part of the API boot schema (an unknown mode fails parseApiEnv)", () => {
    expect(ApiEnvSchema.shape.RATING_ADMISSION_MODE).toBeDefined();
    expect(ApiEnvSchema.shape.RATING_ADMISSION_MODE.safeParse("bogus").success).toBe(false);
    expect(ApiEnvSchema.shape.RATING_ADMISSION_MODE.parse(undefined)).toBe("off");
  });

  it("returns a frozen object", () => {
    expect(Object.isFrozen(parseRatingAdmissionConfig({}))).toBe(true);
  });
});
