import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Step 14 TS-03 / TS-04 / TS-05 source guard on the PROPOSED call identity,
 * call lifecycle and CDR contracts (docs/contracts/proposals/, ADR-0032 §5,
 * ADR-0033 §1–§3, all Proposed). Nothing here is implemented; the guard keeps
 * the proposals from drifting while they are reviewed:
 *
 * - structural: every file parses, every local and cross-file $ref resolves;
 * - closed schemas: every `type: object` has `additionalProperties: false`;
 * - identity patterns: UUIDv7 / UUIDv5 / UUIDv4, `cs:` / `usage:` keys, E.164,
 *   millisecond-UTC timestamps — positive and negative vectors;
 * - SIP Call-ID / tags only as SHA-256 attributes, never identities;
 * - no free-form URI / host / endpoint field anywhere (F-S13-TEL-06 class);
 * - no money, tariff, price or currency field and no policy value: every
 *   policy is a named pending parameter with no value or default;
 * - cdrContentHash covers exactly the record fields minus cdrRecordId;
 * - the proposals are not wired into the generated OpenAPI contract.
 *
 * The proposal files are authored in JSON syntax (valid YAML 1.2), so they are
 * parsed with JSON.parse and no YAML dependency is added to the API package.
 */
const ROOT = join(__dirname, "..", "..", "..", "..");
const DIR = join(ROOT, "docs", "contracts", "proposals");
const IDENTITY = "call-identity.v1.proposal.yaml";
const LIFECYCLE = "call-lifecycle.v1.1.asyncapi.yaml";
const CDR = "cdr-events.v1.1.asyncapi.yaml";
const FILES = [IDENTITY, LIFECYCLE, CDR] as const;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

const docs: Record<string, Obj> = Object.fromEntries(
  FILES.map((f) => [f, JSON.parse(readFileSync(join(DIR, f), "utf8")) as Obj]),
);

function isObj(v: Json | undefined): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Visit every object node with its JSON path and the file it lives in. */
function walk(file: string, node: Json, path: string, visit: (n: Obj, path: string, file: string) => void): void {
  if (Array.isArray(node)) node.forEach((c, i) => walk(file, c, `${path}/${i}`, visit));
  else if (isObj(node)) {
    visit(node, path, file);
    for (const [k, v] of Object.entries(node)) walk(file, v, `${path}/${k}`, visit);
  }
}
function everyNode(visit: (n: Obj, path: string, file: string) => void): void {
  for (const f of FILES) walk(f, docs[f], "#", visit);
}

function resolve(fromFile: string, ref: string): { file: string; node: Obj } {
  const [filePart, pointer = ""] = ref.split("#");
  const file = filePart === "" ? fromFile : filePart;
  expect(FILES as readonly string[], `$ref target file ${file} (from ${fromFile})`).toContain(file);
  let cur: Json = docs[file];
  for (const seg of pointer.split("/").filter(Boolean)) {
    expect(isObj(cur), `${ref} walks an object`).toBe(true);
    cur = (cur as Obj)[seg.replace(/~1/g, "/").replace(/~0/g, "~")];
    expect(cur, `${ref} resolves (segment ${seg})`).toBeDefined();
  }
  expect(isObj(cur), `${ref} resolves to an object`).toBe(true);
  return { file, node: cur as Obj };
}

/** Follow $ref / single allOf wrappers down to the schema carrying a pattern. */
function patternOf(file: string, name: string): RegExp {
  let { file: f, node } = resolve(file, `#/components/schemas/${name}`);
  for (let i = 0; i < 5 && typeof node.pattern !== "string"; i++) {
    const inner = (node.$ref ?? (Array.isArray(node.allOf) && isObj(node.allOf[0]) ? node.allOf[0].$ref : undefined)) as string | undefined;
    expect(inner, `${name} reaches a pattern`).toBeDefined();
    ({ file: f, node } = resolve(f, inner!));
  }
  return new RegExp(node.pattern as string);
}
const idPattern = (name: string) => patternOf(IDENTITY, name);

const V7 = "0190c1a2-3b4c-7d5e-8f60-718293a4b5c6";
const V4 = "0190c1a2-3b4c-4d5e-9f60-718293a4b5c6";
const V5 = "0190c1a2-3b4c-5d5e-af60-718293a4b5c6";

describe("call/CDR contract proposals — structure (Step 14 TS-03/04/05)", () => {
  it("every file is a Proposed, versioned proposal", () => {
    expect(docs[IDENTITY].openapi).toBe("3.1.0");
    expect(docs[LIFECYCLE].asyncapi).toBe("3.0.0");
    expect(docs[CDR].asyncapi).toBe("3.0.0");
    for (const f of FILES) {
      const info = docs[f].info as Obj;
      expect(info["x-telvyn-status"], f).toBe("Proposed");
      expect(String(info.version), f).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+-proposal$/);
    }
  });

  it("every $ref resolves (local and cross-file)", () => {
    let refs = 0;
    everyNode((n, _p, file) => {
      if (typeof n.$ref === "string") {
        refs++;
        resolve(file, n.$ref);
      }
    });
    expect(refs).toBeGreaterThan(50);
  });

  it("every object schema is closed (additionalProperties: false)", () => {
    const open: string[] = [];
    everyNode((n, path, file) => {
      if (n.type === "object" && n.additionalProperties !== false) open.push(`${file} ${path}`);
      // A properties map outside a conditional (if/then/else/allOf/not) must belong to a closed object.
      if (isObj(n.properties) && n.type !== "object" && !/\/(if|then|else|not|allOf\/[0-9]+)$/.test(path)) open.push(`${file} ${path} (untyped properties)`);
    });
    expect(open).toEqual([]);
  });

  it("is not wired into the generated OpenAPI contract", () => {
    const main = readFileSync(join(ROOT, "packages", "contracts", "openapi", "telvyn.v1.yaml"), "utf8");
    for (const f of FILES) expect(main).not.toContain(f);
  });
});

describe("call identity proposal — identity patterns (TS-03)", () => {
  it("callSessionId / eventId / cdrRecordId are lowercase UUIDv7 only", () => {
    for (const name of ["CallSessionId", "EventId", "CdrRecordId"]) {
      const re = idPattern(name);
      expect(re.test(V7), name).toBe(true);
      expect(re.test(V4), name).toBe(false);
      expect(re.test(V7.toUpperCase()), name).toBe(false);
      expect(re.test(`{${V7}}`), name).toBe(false);
      expect(re.test(`urn:uuid:${V7}`), name).toBe(false);
      expect(re.test(V7.replace(/-/g, "")), name).toBe(false);
      expect(re.test("0190c1a2-3b4c-7d5e-cf60-718293a4b5c6"), `${name} bad variant`).toBe(false);
    }
  });

  it("edgeCallRef is a random UUIDv4 and callLegId a derived UUIDv5", () => {
    expect(idPattern("EdgeCallRef").test(V4)).toBe(true);
    expect(idPattern("EdgeCallRef").test(V7)).toBe(false);
    expect(idPattern("CallLegId").test(V5)).toBe(true);
    expect(idPattern("CallLegId").test(V7)).toBe(false);
  });

  it("fraud callKey and usage key are prefix + UUIDv7, nothing else", () => {
    const cs = idPattern("FraudCallKey");
    expect(cs.test(`cs:${V7}`)).toBe(true);
    expect(cs.test(`cs:${V7}:x`)).toBe(false);
    expect(cs.test(`cs:${V4}`)).toBe(false);
    expect(cs.test(`CS:${V7}`)).toBe(false);
    expect(cs.test(` cs:${V7}`)).toBe(false);
    const usage = idPattern("UsageReservationKey");
    expect(usage.test(`usage:${V7}`)).toBe(true);
    expect(usage.test(`cs:${V7}`)).toBe(false);
    const seg = idPattern("FraudSegmentKey");
    expect(seg.test(`cs:${V7}:ext:1`)).toBe(true);
    expect(seg.test(`cs:${V7}:ext:1000`)).toBe(true);
    expect(seg.test(`cs:${V7}:ext:0`)).toBe(false);
    expect(seg.test(`cs:${V7}:ext:1001`)).toBe(false);
    expect(seg.test(`cs:${V7}:ext:01`)).toBe(false);
  });

  it("segment key min/max lengths equal the lengths the pattern and SegmentIndex bounds allow", () => {
    const seg = resolve(IDENTITY, "#/components/schemas/SegmentIndex").node;
    const digits = (n: number) => String(n).length;
    const UUID_LEN = V7.length;
    expect(UUID_LEN).toBe(36);
    for (const [name, prefix] of [["FraudSegmentKey", "cs:"], ["UsageSegmentKey", "usage:"]] as const) {
      const schema = resolve(IDENTITY, `#/components/schemas/${name}`).node;
      const base = prefix.length + UUID_LEN + ":ext:".length;
      expect(schema.minLength, `${name} minLength`).toBe(base + digits(seg.minimum as number));
      expect(schema.maxLength, `${name} maxLength`).toBe(base + digits(seg.maximum as number));
      const re = idPattern(name);
      const shortest = `${prefix}${V7}:ext:${seg.minimum}`;
      const longest = `${prefix}${V7}:ext:${seg.maximum}`;
      expect(re.test(shortest) && shortest.length === schema.minLength, `${name} shortest`).toBe(true);
      expect(re.test(longest) && longest.length === schema.maxLength, `${name} longest`).toBe(true);
    }
    for (const [name, prefix] of [["FraudCallKey", "cs:"], ["UsageReservationKey", "usage:"]] as const) {
      const schema = resolve(IDENTITY, `#/components/schemas/${name}`).node;
      expect(schema.minLength, name).toBe(prefix.length + UUID_LEN);
      expect(schema.maxLength, name).toBe(prefix.length + UUID_LEN);
    }
  });

  it("callLegId derivation inputs are fixed: namespace pending, INGRESS is attempt 0", () => {
    const leg = resolve(IDENTITY, "#/components/schemas/CallLegId").node;
    const d = leg["x-telvyn-derivation"] as Obj;
    expect(d.namespace).toBe("TELVYN_LEG_NS");
    expect(d.input).toBe("#/components/schemas/CallLegIdDerivationInput");
    expect(leg["x-telvyn-pending-parameter"]).toBe("TELVYN_LEG_NS");
    const input = resolve(IDENTITY, "#/components/schemas/CallLegIdDerivationInput").node;
    expect(input.required).toEqual(["callSessionId", "legRole", "attemptIndex"]);
    expect(JSON.stringify(input.then)).toContain('"attemptIndex":{"const":0}');
    expect(resolve(IDENTITY, "#/components/schemas/LegRole").node.enum).toEqual(["INGRESS", "EGRESS"]);
  });

  it("CDR dedup key is exactly (sourceSystem, callLegId, recordKind, recordVersion)", () => {
    const key = resolve(IDENTITY, "#/components/schemas/CdrDedupKey").node;
    expect(key.required).toEqual(["sourceSystem", "callLegId", "recordKind", "recordVersion"]);
    expect(Object.keys(key.properties as Obj)).toEqual(key.required);
  });

  it("timestamps are millisecond UTC with Z, one spelling per instant", () => {
    const ts = idPattern("UtcMillisTimestamp");
    expect(ts.test("2026-12-20T10:15:30.123Z")).toBe(true);
    expect(ts.test("2026-12-20T10:15:30Z")).toBe(false);
    expect(ts.test("2026-12-20T10:15:30.123+00:00")).toBe(false);
    expect(ts.test("2026-12-20T10:15:30.123456Z")).toBe(false);
    expect(ts.test("2026-12-20 10:15:30.123Z")).toBe(false);
  });

  it("SIP Call-ID and tags appear only as SHA-256 attributes, never identities", () => {
    const sip = resolve(IDENTITY, "#/components/schemas/SipAttributes").node;
    expect(sip["x-telvyn-identity"]).toBe(false);
    expect(sip.minProperties).toBe(1);
    expect(sip["x-telvyn-pending-parameter"]).toBe("SIP_ATTRIBUTE_DIGEST_INPUT");
    expect(Object.keys(sip.properties as Obj).every((k) => k.endsWith("Sha256"))).toBe(true);
    const raw: string[] = [];
    everyNode((n, path, file) => {
      if (!isObj(n.properties)) return;
      for (const k of Object.keys(n.properties)) {
        if (/^(sip)?(callid|call_id|fromtag|totag|branch|via|tag)$/i.test(k) || (/sip|callid|tag|branch/i.test(k) && !/Sha256$/.test(k) && !/^sip(Code|FinalCode)?$/.test(k)))
          raw.push(`${file} ${path}/${k}`);
      }
    });
    expect(raw).toEqual([]);
  });
});

describe("call lifecycle proposal — closed, ordered, idempotent events (TS-04)", () => {
  const schemas = (docs[LIFECYCLE].components as Obj).schemas as Obj;
  const channel = ((docs[LIFECYCLE].channels as Obj).callLifecycle as Obj).messages as Obj;
  const channelTypes = Object.values(channel).map((m) => {
    const msg = resolve(LIFECYCLE, (m as Obj).$ref as string).node;
    const payload = resolve(LIFECYCLE, (msg.payload as Obj).$ref as string).node;
    return { name: msg.name, payload };
  });

  it("carries exactly the ADR-0033 §2 event types; call.reauthorized stays off the channel (OD-B06)", () => {
    expect(channelTypes.map((t) => t.name).sort()).toEqual(
      ["call.admission.requested", "call.admitted", "call.answered", "call.ended", "call.leg.state_changed", "call.lost", "call.rejected"],
    );
    expect(channelTypes.map((t) => t.name)).not.toContain("call.reauthorized");
    expect((schemas.CallReauthorized as Obj)["x-telvyn-status"]).toMatch(/owner-pending \(OD-B06\)/);
  });

  it("every event pins eventType and requires the ordering + idempotency envelope", () => {
    for (const { name, payload } of [...channelTypes, { name: "call.reauthorized", payload: schemas.CallReauthorized as Obj }]) {
      const props = payload.properties as Obj;
      expect((props.eventType as Obj).const, String(name)).toBe(name);
      for (const f of ["eventId", "eventType", "schemaVersion", "occurredAt", "edgeNodeId", "callSessionId", "sequence", "sessionState"])
        expect(payload.required, `${name} requires ${f}`).toContain(f);
      expect((props.eventId as Obj).$ref).toBe(`${IDENTITY}#/components/schemas/EventId`);
      expect((props.sequence as Obj).$ref).toBe(`${IDENTITY}#/components/schemas/EventSequence`);
      expect((props.callSessionId as Obj).$ref).toBe(`${IDENTITY}#/components/schemas/CallSessionId`);
      expect(props).not.toHaveProperty("tenantId");
      expect(props, `${name} has no server-set receivedAt`).not.toHaveProperty("receivedAt");
    }
    const seq = resolve(IDENTITY, "#/components/schemas/EventSequence").node;
    expect(seq.minimum).toBe(1);
    expect(String(seq.description)).toContain("per (callSessionId, edgeNodeId)");
  });

  it("states ordering, dedup and gap semantics with the gap window as a pending parameter", () => {
    const s = docs[LIFECYCLE]["x-telvyn-semantics"] as Obj;
    expect(s.ordering).toMatch(/per \(callSessionId, edgeNodeId\) by sequence/);
    expect(s.idempotency).toMatch(/eventId/);
    expect(s.idempotency).toMatch(/RFC 8785/);
    expect(s.serverFields).toMatch(/SERVER_FIELD_SUPPLIED/);
    expect(s.authority).toMatch(/admitting node or a member of that session's recorded dmq group/);
    expect(s.gaps).toMatch(/EVENT_GAP_BUFFER_WINDOW \(pending\)/);
  });
});

describe("CDR proposal — record, dedup and content hash (TS-05)", () => {
  const schemas = (docs[CDR].components as Obj).schemas as Obj;
  const record = schemas.CdrRecord as Obj;

  it("cdrContentHash covers exactly the record fields except cdrRecordId", () => {
    const fields = Object.keys(record.properties as Obj).filter((k) => k !== "cdrRecordId");
    expect(record["x-telvyn-immutable-fields"]).toEqual(fields);
    const canon = resolve(IDENTITY, "#/components/schemas/CdrContentHash").node["x-telvyn-canonicalization"] as Obj;
    expect(canon.hashVersion).toBe(1);
    expect(String(canon.preimage)).toMatch(/RFC 8785/);
  });

  it("binds CDR ingest to the session's admitting node / dmq group and never leaks storedCdrRecordId on rejection", () => {
    const s = docs[CDR]["x-telvyn-semantics"] as Obj;
    expect(s.authority).toMatch(/admitting node or a member of that session's recorded dmq group/);
    expect(s.authority).toMatch(/NODE_NOT_AUTHORIZED/);
    expect(s.authority).toMatch(/BEFORE any dedup or content-hash comparison/);
    const result = JSON.stringify(schemas.CdrIngestResult);
    expect(result).toContain('"rejectCode":{"type":"string","enum":["SCHEMA","NODE_NOT_AUTHORIZED","SERVER_FIELD_SUPPLIED"]}');
    expect(result).toContain('{"if":{"properties":{"status":{"const":"REJECTED"}}},"then":{"not":{"required":["storedCdrRecordId"]}');
  });

  it("hashed nested objects can never be empty (absent vs empty cannot hash differently)", () => {
    const props = record.properties as Obj;
    expect((props.mediaStats as Obj).minProperties).toBe(1);
    expect((props.sip as Obj).$ref).toBe(`${IDENTITY}#/components/schemas/SipAttributes`);
    expect(resolve(IDENTITY, "#/components/schemas/SipAttributes").node.minProperties).toBe(1);
    const canon = resolve(IDENTITY, "#/components/schemas/CdrContentHash").node["x-telvyn-canonicalization"] as Obj;
    expect(JSON.stringify(canon.rules)).toMatch(/Empty objects are invalid/);
  });

  it("defines true-duplicate vs conflicting-duplicate and leaves late billing owner-pending", () => {
    const s = docs[CDR]["x-telvyn-semantics"] as Obj;
    expect(s.trueDuplicate).toMatch(/same cdrContentHash -> DUPLICATE/);
    expect(s.conflictingDuplicate).toMatch(/different cdrContentHash -> CONFLICT/);
    expect(s.conflictingDuplicate).toMatch(/never overwritten/);
    expect((s.lateRecords as Obj).status).toBe("owner-pending (OD-C09)");
    const quarantined = JSON.stringify(schemas.CdrQuarantined);
    expect(quarantined).toContain('"enum":["ORPHAN","CONFLICT"]}}},"then":{"properties":{"severity":{"const":"CRITICAL"}}}');
  });

  it("bounds numbers to E.164 and targets to verified htable references", () => {
    const props = record.properties as Obj;
    const e164 = new RegExp((props.calledNumber as Obj).pattern as string);
    expect(e164.test("+447000000000")).toBe(true);
    expect(e164.test("sip:+447000000000@premium.example")).toBe(false);
    expect(e164.test("447000000000")).toBe(false);
    const target = new RegExp((props.targetRef as Obj).pattern as string);
    expect(target.test(`trunk:${V7}`)).toBe(true);
    expect(target.test("sip:+447000000000@premium.example")).toBe(false);
  });
});

describe("call/CDR contract proposals — no endpoints, no money, no policy values", () => {
  it("has no free-form URI / host / endpoint field anywhere", () => {
    const bad: string[] = [];
    everyNode((n, path, file) => {
      if (n.format === "uri" || n.format === "uri-reference" || n.format === "hostname" || n.format === "ipv4" || n.format === "ipv6") bad.push(`${file} ${path}`);
      if (isObj(n.properties))
        for (const k of Object.keys(n.properties)) if (/(uri|url|host|address|endpoint|contact|domain)$/i.test(k)) bad.push(`${file} ${path}/${k}`);
    });
    expect(bad).toEqual([]);
  });

  it("has no money, tariff, price or currency field", () => {
    const bad: string[] = [];
    everyNode((n, path, file) => {
      if (isObj(n.properties))
        for (const k of Object.keys(n.properties))
          if (/(micros|minor|amount|price|charge|cost|tariff|rate|currency|balance|fee|money)/i.test(k)) bad.push(`${file} ${path}/${k}`);
      if (typeof n.$ref === "string" && /Micros|Money/.test(n.$ref)) bad.push(`${file} ${path} $ref`);
    });
    expect(bad).toEqual([]);
  });

  it("chooses no policy value: no defaults/examples, pending parameters carry no value", () => {
    const bad: string[] = [];
    everyNode((n, path, file) => {
      for (const k of ["default", "examples", "example"]) if (k in n) bad.push(`${file} ${path}/${k}`);
    });
    expect(bad).toEqual([]);
    for (const f of FILES) {
      const registry = docs[f]["x-telvyn-pending-parameters"] as Obj[];
      expect(Array.isArray(registry), f).toBe(true);
      const names = new Set(registry.map((p) => p.name));
      for (const p of registry) {
        expect(p.status, `${f} ${p.name}`).toBe("PENDING");
        expect(Object.keys(p).sort(), `${f} ${p.name} has no value`).toEqual(["decidedBy", "meaning", "name", "status"]);
        expect(String(p.name)).toMatch(/^[A-Z][A-Z0-9_]+$/);
      }
      walk(f, docs[f], "#", (n, path) => {
        const ref = n["x-telvyn-pending-parameter"];
        if (ref !== undefined) expect(names.has(ref as string), `${f} ${path} -> ${ref}`).toBe(true);
      });
    }
  });
});
