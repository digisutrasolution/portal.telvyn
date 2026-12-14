import { describe, expect, it } from "vitest";
import { RefreshDto } from "./dto";

describe("RefreshDto (AUTH-REFRESH-001: contract requestBody.required=false)", () => {
  it("accepts an absent body (Express 5 leaves req.body undefined) as an empty object", () => {
    expect(RefreshDto.parse(undefined)).toEqual({});
  });

  it("accepts an empty JSON object", () => {
    expect(RefreshDto.parse({})).toEqual({});
  });

  it("accepts a well-formed body-transport refresh token", () => {
    const refreshToken = "r".repeat(43);
    expect(RefreshDto.parse({ refreshToken })).toEqual({ refreshToken });
  });

  it("still rejects a present but invalid body", () => {
    expect(() => RefreshDto.parse({ refreshToken: "short" })).toThrow();
    expect(() => RefreshDto.parse({ refreshToken: "x".repeat(513) })).toThrow();
    expect(() => RefreshDto.parse({ refreshToken: 42 })).toThrow();
  });

  it("rejects null and non-object bodies rather than treating them as absent", () => {
    expect(() => RefreshDto.parse(null)).toThrow();
    expect(() => RefreshDto.parse("token")).toThrow();
    expect(() => RefreshDto.parse([])).toThrow();
  });
});
