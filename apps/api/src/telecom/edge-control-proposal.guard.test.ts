import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * F-S13-TEL-06 source guard on the edge-control PROPOSAL contract
 * (`docs/contracts/proposals/edge-control.v1.proposal.yaml`, ADR-0032 C2).
 *
 * The admission decision's egress targets must be REFERENCES ONLY: the edge
 * resolves every endpoint from the verified `telvyn` htable (C1, re-dump
 * verified) and never from free text in the admission response. A free
 * `targets[].uri` beside `targetRef` would let a control-plane defect, a
 * compromised gateway or tenant-controlled text steer egress to an endpoint
 * that is not in the verified carrier/trunk set (toll fraud, egress steering).
 *
 * Text-level check (no YAML dependency in the API package): the
 * `AdmissionDecision.targets.items` block is isolated by indentation.
 */
const PROPOSAL = join(__dirname, "..", "..", "..", "..", "docs", "contracts", "proposals", "edge-control.v1.proposal.yaml");

function targetItemsBlock(text: string): string {
  const lines = text.split(/\r?\n/);
  const decision = lines.findIndex((l) => /^ {4}AdmissionDecision:\s*$/.test(l));
  expect(decision, "AdmissionDecision schema present").toBeGreaterThan(-1);
  const targets = lines.findIndex((l, i) => i > decision && /^ {8}targets:\s*$/.test(l));
  expect(targets, "AdmissionDecision.targets present").toBeGreaterThan(-1);
  const out: string[] = [];
  for (let i = targets + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== "" && !/^ {9,}/.test(l)) break; // dedent → end of the targets property
    out.push(l);
  }
  return out.join("\n");
}

describe("edge-control proposal — admission targets are references only (F-S13-TEL-06)", () => {
  const block = targetItemsBlock(readFileSync(PROPOSAL, "utf8"));

  it("carries no free endpoint field (uri / host / address) in targets[]", () => {
    expect(block).not.toMatch(/^\s+(uri|host|address|endpoint)\s*:/m);
    expect(block).not.toMatch(/required:\s*\[[^\]]*\buri\b/);
  });

  it("closes the target object and requires a namespaced htable targetRef", () => {
    expect(block).toMatch(/additionalProperties:\s*false/);
    expect(block).toMatch(/required:\s*\[[^\]]*\btargetRef\b/);
    // targetRef is bounded to the verified htable namespaces (carrier/trunk), not free text.
    const ref = /^\s+targetRef:\s*\{\s*type:[^}]*pattern:\s*"([^"]+)"/m.exec(block);
    expect(ref, "targetRef has a pattern").not.toBeNull();
    const re = new RegExp(ref![1]);
    expect(re.test("carrier:0190c1a2-0000-7000-8000-000000000001:1")).toBe(true);
    expect(re.test("trunk:0190c1a2-0000-7000-8000-000000000001")).toBe(true);
    expect(re.test("sip:+447000000000@premium.example")).toBe(false);
    expect(re.test("acl:203.0.113.10")).toBe(false);
    expect(re.test("ks:global")).toBe(false);
    expect(re.test("trunk:------------------------------------")).toBe(false);
    expect(re.test("trunk:0190C1A2-0000-7000-8000-000000000001")).toBe(false);
  });

  it("bounds any egress number to E.164 (a number, never a URI)", () => {
    const num = /^\s+egressNumber:\s*\{\s*type:[^}]*pattern:\s*"([^"]+)"/m.exec(block);
    expect(num, "egressNumber has an E.164 pattern").not.toBeNull();
    const re = new RegExp(num![1].replace(/\\\\/g, "\\"));
    expect(re.test("+447000000000")).toBe(true);
    expect(re.test("sip:+447000000000@premium.example")).toBe(false);
    expect(re.test("+44700;user=phone")).toBe(false);
  });

  it("requires egressNumber for every carrier target (never the raw ingress user part)", () => {
    expect(block).toMatch(/if:\s*\{\s*properties:\s*\{\s*targetRef:\s*\{\s*pattern:\s*"\^carrier:"\s*\}\s*\}\s*\}/);
    expect(block).toMatch(/then:\s*\{\s*required:\s*\[\s*egressNumber\s*\]\s*\}/);
  });

  it("closes the AdmissionDecision object so no decision-level endpoint field can be added", () => {
    const text = readFileSync(PROPOSAL, "utf8");
    expect(text).toMatch(/^ {4}AdmissionDecision:\r?\n {6}type: object\r?\n {6}additionalProperties: false\r?\n/m);
  });
});
