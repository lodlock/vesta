import {
  buildImageDiagnosticRecord,
  sanitizeImageLogFields,
  sanitizeImageMessage,
} from "../image-privacy";

describe("H8 image privacy & diagnostics", () => {
  const SECRET_PROMPT = "a private portrait of my grandmother at Lake Como";
  const SECRET_NEG = "blurry watermark secret";

  it("strips prompt, negativePrompt, image bytes, and base64 blobs from log fields", () => {
    const out = sanitizeImageLogFields(
      {
        moduleId: "lodnarb.test.pattern",
        moduleVersion: "1.0.0",
        prompt: SECRET_PROMPT,
        negativePrompt: SECRET_NEG,
        imageBytes: new Uint8Array([1, 2, 3, 4]),
        imageBase64: "AAAA",
        blob: "secret-blob",
        durationMs: 412,
        peakRamBytes: 123456,
        status: "ok",
      },
      { prompt: SECRET_PROMPT, negativePrompt: SECRET_NEG },
    );

    expect(out).toEqual({
      moduleId: "lodnarb.test.pattern",
      moduleVersion: "1.0.0",
      durationMs: 412,
      peakRamBytes: 123456,
      status: "ok",
    });
    expect(JSON.stringify(out)).not.toContain("grandmother");
    expect(JSON.stringify(out)).not.toContain("watermark");
  });

  it("redacts user prompt text if an engine echoes it inside an error message", () => {
    const msg = sanitizeImageMessage(
      `Failed to encode "${SECRET_PROMPT}" on backend`,
      { prompt: SECRET_PROMPT, negativePrompt: SECRET_NEG },
    );
    expect(msg).not.toContain(SECRET_PROMPT);
    expect(msg).toContain("[redacted]");
  });

  it("builds diagnostic records containing only module id, version, timings, memory, and errors", () => {
    const rec = buildImageDiagnosticRecord({
      moduleId: "lodnarb.test.pattern",
      moduleVersion: "2.0.0",
      outcome: "failed",
      durationMs: 850,
      peakRamBytes: 33_554_432,
      availableRamBytes: 2_147_483_648,
      errorCode: "MODULE_WORKER_CRASHED",
      errorMessage: `Crash on prompt ${SECRET_PROMPT}`,
      prompt: SECRET_PROMPT,
      negativePrompt: SECRET_NEG,
    });
    expect(rec.moduleId).toBe("lodnarb.test.pattern");
    expect(rec.moduleVersion).toBe("2.0.0");
    expect(rec.durationMs).toBe(850);
    expect(rec.peakRamBytes).toBe(33_554_432);
    expect(rec.availableRamBytes).toBe(2_147_483_648);
    expect(rec.errorCode).toBe("MODULE_WORKER_CRASHED");
    expect(rec.errorMessage).not.toContain(SECRET_PROMPT);
    expect(JSON.stringify(rec)).not.toContain("grandmother");
  });
});
