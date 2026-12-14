import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import {
  ArgSchemasForTest,
  DEFAULT_EDIT_MODEL,
  DEFAULT_GENERATE_MODEL,
  fetchModelShutdown,
  isImageModelId,
  KNOWN_IMAGE_MODELS,
  model,
  openaiError,
  pickOutputFormat,
  resolveImageParams,
  resolveOutputOptions,
  RETIRED_IMAGE_MODELS,
  summarizeImageModels,
} from "./image.ts";

// Fixed dates so lifecycle tests never become time bombs.
const BEFORE_SHUTDOWNS = "2026-10-07";
const AFTER_OCT_23 = "2026-10-24";
const AFTER_DEC_1 = "2026-12-02";

// A 1x1 transparent PNG, base64-encoded.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

interface Captured {
  url: string;
  init?: RequestInit;
}

/** Swap `globalThis.fetch` for a stub that records calls; returns a restore function. */
function mockFetch(
  calls: Captured[],
  status = 200,
  body = JSON.stringify({ data: [{ b64_json: PNG_B64 }] }),
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    return Promise.resolve(new Response(body, { status }));
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** A fake method context rooted in a temp dir that records `writeResource` calls. */
function fakeContext(repoDir: string) {
  const writes: Array<
    { spec: string; name: string; data: Record<string, unknown> }
  > = [];
  const ctx = {
    globalArgs: { apiKey: "test-key", liveLifecycleCheck: false },
    repoDir,
    logger: { info: () => {}, warning: () => {} },
    writeResource: (
      spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      writes.push({ spec, name, data });
      return Promise.resolve({ name, specName: spec });
    },
  };
  return { ctx, writes };
}

// deno-lint-ignore no-explicit-any
const methods = model.methods as Record<string, any>;

function parseArgs(method: string, input: Record<string, unknown>) {
  return methods[method].arguments.parse(input);
}

Deno.test("model version and per-method defaults", () => {
  assertEquals(model.version, "2026.12.14.2");
  assertEquals(DEFAULT_GENERATE_MODEL, "gpt-image-2.5-flare");
  assertEquals(DEFAULT_EDIT_MODEL, "gpt-image-2.5-sunburst");
  for (const m of [DEFAULT_GENERATE_MODEL, DEFAULT_EDIT_MODEL]) {
    assert(m in KNOWN_IMAGE_MODELS);
    assertEquals(KNOWN_IMAGE_MODELS[m].shutdown, undefined);
  }
  const gen = parseArgs("generate", { prompt: "x" });
  assertEquals(gen.model, DEFAULT_GENERATE_MODEL);
  assertEquals(gen.size, undefined);
  assertEquals(gen.quality, undefined);
  const edit = parseArgs("edit", { prompt: "x", imagePath: "/tmp/a.png" });
  assertEquals(edit.model, DEFAULT_EDIT_MODEL);
});

Deno.test("model argument accepts unknown identifiers", () => {
  const args = parseArgs("generate", {
    prompt: "x",
    model: "gpt-image-9-example",
  });
  assertEquals(args.model, "gpt-image-9-example");
});

Deno.test("resolveImageParams defaults known models and warns before a shutdown", () => {
  assertEquals(resolveImageParams("gpt-image-2.5-flare", "generate"), {
    size: "1536x1024",
    quality: "high",
    notice: undefined,
  });
  const old = resolveImageParams(
    "gpt-image-1",
    "generate",
    undefined,
    undefined,
    BEFORE_SHUTDOWNS,
  );
  assertEquals(old.size, "1536x1024");
  assert(old.notice?.includes("2026-10-23"));
});

Deno.test("resolveImageParams matches dated snapshots to their family", () => {
  const r = resolveImageParams(
    "gpt-image-2.5-sunburst-2026-09-08",
    "edit",
    undefined,
    "max",
  );
  assertEquals(r.quality, "max");
  assertEquals(r.size, "auto");
});

Deno.test("resolveImageParams refuses shut-down and retired models locally", () => {
  assertThrows(
    () =>
      resolveImageParams(
        "gpt-image-1",
        "generate",
        undefined,
        undefined,
        AFTER_OCT_23,
      ),
    Error,
    "shut down by OpenAI on 2026-10-23",
  );
  assertThrows(
    () =>
      resolveImageParams(
        "gpt-image-1.5",
        "edit",
        undefined,
        undefined,
        AFTER_DEC_1,
      ),
    Error,
    "shut down by OpenAI on 2026-12-01",
  );
  for (const m of Object.keys(RETIRED_IMAGE_MODELS)) {
    assertThrows(
      () => resolveImageParams(m, "generate"),
      Error,
      "shut down by OpenAI",
    );
  }
});

Deno.test("resolveImageParams validates flexible sizes and 2.5-only qualities", () => {
  for (
    const ok of ["auto", "1536x864", "2560x1440", "3840x2160", "1024x3072"]
  ) {
    assertEquals(
      resolveImageParams("gpt-image-2.5-flare", "generate", ok).size,
      ok,
    );
  }
  for (const bad of ["1000x1000", "4096x2304", "1024x4096", "big"]) {
    assertThrows(
      () => resolveImageParams("gpt-image-2.5-flare", "generate", bad),
      Error,
      "not valid",
    );
  }
  assertThrows(
    () =>
      resolveImageParams(
        "gpt-image-1.5",
        "generate",
        "1536x864",
        undefined,
        BEFORE_SHUTDOWNS,
      ),
    Error,
    "not valid",
  );
  assertThrows(
    () => resolveImageParams("gpt-image-2", "generate", undefined, "max"),
    Error,
    "not valid",
  );
});

Deno.test("resolveImageParams passes unknown models through and omits unset fields", () => {
  assertEquals(resolveImageParams("gpt-image-9-example", "generate"), {
    size: undefined,
    quality: undefined,
  });
  assertEquals(
    resolveImageParams("gpt-image-9-example", "edit", "2048x2048", "ultra"),
    { size: "2048x2048", quality: "ultra" },
  );
});

Deno.test("generate sends the default model and never sends response_format", async () => {
  const repoDir = await Deno.makeTempDir();
  const calls: Captured[] = [];
  const restore = mockFetch(calls);
  const { ctx, writes } = fakeContext(repoDir);
  try {
    await methods.generate.execute(
      parseArgs("generate", { prompt: "a test image" }),
      ctx,
    );
  } finally {
    restore();
    await Deno.remove(repoDir, { recursive: true });
  }
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, "https://api.openai.com/v1/images/generations");
  const body = JSON.parse(calls[0].init?.body as string);
  assertEquals(body.model, DEFAULT_GENERATE_MODEL);
  assertEquals(body.size, "1536x1024");
  assertEquals(body.quality, "high");
  assert(!("response_format" in body));
  assertEquals(writes[0].data.model, DEFAULT_GENERATE_MODEL);
  // No revised_prompt in the response: the field is omitted, not "".
  assert(!("revisedPrompt" in writes[0].data));
});

Deno.test("generate with an unknown model omits unset fields instead of sending null", async () => {
  const repoDir = await Deno.makeTempDir();
  const calls: Captured[] = [];
  const restore = mockFetch(calls);
  const { ctx, writes } = fakeContext(repoDir);
  try {
    await methods.generate.execute(
      parseArgs("generate", { prompt: "x", model: "gpt-image-9-example" }),
      ctx,
    );
  } finally {
    restore();
    await Deno.remove(repoDir, { recursive: true });
  }
  const body = JSON.parse(calls[0].init?.body as string);
  assertEquals(Object.keys(body).sort(), ["model", "n", "prompt"]);
  assertEquals(writes[0].data.size, "default");
});

Deno.test("generate refuses a retired model and an invalid size before calling the API", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls);
  const { ctx } = fakeContext("/nonexistent");
  try {
    await assertRejects(
      () =>
        methods.generate.execute(
          parseArgs("generate", { prompt: "x", model: "dall-e-3" }),
          ctx,
        ),
      Error,
      "shut down by OpenAI",
    );
    await assertRejects(
      () =>
        methods.generate.execute(
          parseArgs("generate", { prompt: "x", size: "1000x1000" }),
          ctx,
        ),
      Error,
      "not valid",
    );
  } finally {
    restore();
  }
  assertEquals(calls.length, 0);
});

Deno.test("generate surfaces API errors and a response with no base64 image", async () => {
  const repoDir = await Deno.makeTempDir();
  const { ctx } = fakeContext(repoDir);
  try {
    let restore = mockFetch([], 400, "model_not_found");
    try {
      await assertRejects(
        () =>
          methods.generate.execute(parseArgs("generate", { prompt: "x" }), ctx),
        Error,
        "OpenAI API error (400)",
      );
    } finally {
      restore();
    }
    restore = mockFetch(
      [],
      200,
      JSON.stringify({ data: [{ url: "https://example.com/a.png" }] }),
    );
    try {
      await assertRejects(
        () =>
          methods.generate.execute(parseArgs("generate", { prompt: "x" }), ctx),
        Error,
        "no base64 image data",
      );
    } finally {
      restore();
    }
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("edit defaults to sunburst and omits response_format", async () => {
  const repoDir = await Deno.makeTempDir();
  const imagePath = `${repoDir}/source.png`;
  await Deno.writeFile(
    imagePath,
    Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0)),
  );
  const calls: Captured[] = [];
  const restore = mockFetch(calls);
  const { ctx, writes } = fakeContext(repoDir);
  try {
    await methods.edit.execute(
      parseArgs("edit", {
        prompt: "make it blue",
        imagePath,
        quality: "xhigh",
      }),
      ctx,
    );
  } finally {
    restore();
    await Deno.remove(repoDir, { recursive: true });
  }
  assertEquals(calls[0].url, "https://api.openai.com/v1/images/edits");
  const form = calls[0].init?.body as FormData;
  assertEquals(form.get("model"), DEFAULT_EDIT_MODEL);
  // Edits default to auto so the output keeps the source's aspect ratio.
  assertEquals(form.get("size"), "auto");
  assertEquals(form.get("quality"), "xhigh");
  assertEquals(form.get("response_format"), null);
  assertEquals(writes[0].data.model, DEFAULT_EDIT_MODEL);
});

Deno.test("shutdown applies on the date itself, to dated snapshots, and to chatgpt-image-latest", () => {
  assertThrows(
    () =>
      resolveImageParams(
        "gpt-image-1",
        "generate",
        undefined,
        undefined,
        "2026-10-23",
      ),
    Error,
    "shut down",
  );
  assertThrows(
    () =>
      resolveImageParams(
        "gpt-image-1.5-2025-12-16",
        "generate",
        undefined,
        undefined,
        AFTER_DEC_1,
      ),
    Error,
    "shut down",
  );
  assertThrows(
    () =>
      resolveImageParams(
        "chatgpt-image-latest",
        "edit",
        undefined,
        undefined,
        AFTER_DEC_1,
      ),
    Error,
    "shut down",
  );
  assert(
    resolveImageParams(
      "gpt-image-1",
      "generate",
      undefined,
      undefined,
      "2026-10-22",
    ).notice,
  );
});

Deno.test("degenerate flexible sizes are refused", () => {
  for (const bad of ["0x0", "0x1024", "16x0", "8x16"]) {
    assertThrows(
      () => resolveImageParams("gpt-image-2.5-flare", "generate", bad),
      Error,
      "not valid",
    );
  }
});

Deno.test("openaiError parses the message, masks key fragments, and flags retryable statuses", () => {
  const e401 = openaiError(
    401,
    JSON.stringify({
      error: {
        message: "Incorrect API key provided: sk-proj-****abcd.",
        code: "invalid_api_key",
      },
    }),
  );
  assert(e401.message.includes("Incorrect API key provided"));
  assert(!e401.message.includes("abcd"));
  assert(e401.message.includes("invalid_api_key"));
  assert(!e401.message.includes("Retryable"));
  const e503 = openaiError(
    503,
    "<html><body>Service Unavailable</body></html>",
  );
  assert(e503.message.includes("Service Unavailable"));
  assert(!e503.message.includes("<html>"));
  assert(e503.message.includes("Retryable"));
  assert(openaiError(429, "x".repeat(2000)).message.length < 600);
});

Deno.test("edit labels JPEG sources correctly and refuses unsupported file types", async () => {
  const repoDir = await Deno.makeTempDir();
  const jpg = `${repoDir}/source.jpg`;
  await Deno.writeFile(
    jpg,
    Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0)),
  );
  const calls: Captured[] = [];
  const restore = mockFetch(calls);
  const { ctx } = fakeContext(repoDir);
  try {
    await methods.edit.execute(
      parseArgs("edit", { prompt: "x", imagePath: jpg }),
      ctx,
    );
    const file = (calls[0].init?.body as FormData).get("image") as File;
    assertEquals(file.type, "image/jpeg");
    assertEquals(file.name, "image.jpg");
    await assertRejects(
      () =>
        methods.edit.execute(
          parseArgs("edit", {
            prompt: "x",
            imagePath: `${repoDir}/source.gif`,
          }),
          ctx,
        ),
      Error,
      "must be a .png, .jpg, .jpeg or .webp",
    );
  } finally {
    restore();
    await Deno.remove(repoDir, { recursive: true });
  }
  assertEquals(calls.length, 1);
});

Deno.test("the upgrade chain ends at the current version and keeps attributes", () => {
  // deno-lint-ignore no-explicit-any
  const upgrades = (model as any).upgrades as Array<{
    toVersion: string;
    upgradeAttributes: (o: Record<string, unknown>) => Record<string, unknown>;
  }>;
  assertEquals(upgrades.at(-1)?.toVersion, model.version);
  assertEquals(upgrades[0].upgradeAttributes({ apiKey: "k" }), { apiKey: "k" });
});

Deno.test("a timeout becomes a clear error that warns about billing", async () => {
  const repoDir = await Deno.makeTempDir();
  const original = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.reject(
      new DOMException("The operation timed out.", "TimeoutError"),
    )) as typeof fetch;
  const { ctx } = fakeContext(repoDir);
  try {
    await assertRejects(
      () =>
        methods.generate.execute(parseArgs("generate", { prompt: "x" }), ctx),
      Error,
      "may still complete and be billed",
    );
  } finally {
    globalThis.fetch = original;
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("openaiError survives a non-string error message", () => {
  const e = openaiError(
    500,
    JSON.stringify({ error: { message: { nested: true } } }),
  );
  assert(e.message.startsWith("OpenAI API error (500)"));
});

Deno.test("edit accepts upper-case image extensions", async () => {
  const repoDir = await Deno.makeTempDir();
  const src = `${repoDir}/SOURCE.PNG`;
  await Deno.writeFile(
    src,
    Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0)),
  );
  const calls: Captured[] = [];
  const restore = mockFetch(calls);
  const { ctx } = fakeContext(repoDir);
  try {
    await methods.edit.execute(
      parseArgs("edit", { prompt: "x", imagePath: src }),
      ctx,
    );
  } finally {
    restore();
    await Deno.remove(repoDir, { recursive: true });
  }
  assertEquals(
    ((calls[0].init?.body as FormData).get("image") as File).type,
    "image/png",
  );
});

Deno.test("GPT-Image-2.6 models are known, flexible, and take xhigh and max", () => {
  for (const m of ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]) {
    assert(m in KNOWN_IMAGE_MODELS);
    const r = resolveImageParams(
      m,
      "edit",
      "2560x1440",
      "max",
      BEFORE_SHUTDOWNS,
    );
    assertEquals(r, { size: "2560x1440", quality: "max", notice: undefined });
  }
});

Deno.test("gpt-image-2 and its snapshot warn before 2027-02-10 and are refused from it", () => {
  for (const m of ["gpt-image-2", "gpt-image-2-2026-04-21"]) {
    const r = resolveImageParams(
      m,
      "generate",
      undefined,
      undefined,
      "2027-02-09",
    );
    assert(r.notice?.includes("2027-02-10"));
    assert(r.notice?.includes("gpt-image-2.6"));
    assertThrows(
      () =>
        resolveImageParams(m, "generate", undefined, undefined, "2027-02-10"),
      Error,
      "shut down",
    );
  }
});

Deno.test("a live shutdown_date overrides the table and covers unknown models", () => {
  // Live date earlier than the table: the live one wins.
  assertThrows(
    () =>
      resolveImageParams(
        "gpt-image-2",
        "generate",
        undefined,
        undefined,
        "2027-01-05",
        "2027-01-01",
      ),
    Error,
    "2027-01-01",
  );
  // Unknown model: warned before, refused on/after, fields still pass through.
  const before = resolveImageParams(
    "gpt-image-9-example",
    "generate",
    "2048x2048",
    undefined,
    "2027-03-01",
    "2027-04-01",
  );
  assertEquals(before.size, "2048x2048");
  assert(before.notice?.includes("2027-04-01"));
  assertThrows(
    () =>
      resolveImageParams(
        "gpt-image-9-example",
        "generate",
        undefined,
        undefined,
        "2027-04-01",
        "2027-04-01",
      ),
    Error,
    "deprecations",
  );
  // null (none announced) leaves the table in charge.
  assert(
    resolveImageParams(
      "gpt-image-2",
      "generate",
      undefined,
      undefined,
      "2026-12-14",
      null,
    )
      .notice,
  );
});

Deno.test("fetchModelShutdown reads the date, treats absence as null, and never throws", async () => {
  const calls: Captured[] = [];
  let restore = mockFetch(
    calls,
    200,
    JSON.stringify({ id: "m", shutdown_date: "2027-02-10" }),
  );
  try {
    assertEquals(await fetchModelShutdown("k", "gpt-image-2"), {
      shutdownDate: "2027-02-10",
    });
    assert(calls[0].url.endsWith("/v1/models/gpt-image-2"));
  } finally {
    restore();
  }
  restore = mockFetch([], 200, JSON.stringify({ id: "m" }));
  try {
    assertEquals(await fetchModelShutdown("k", "m"), { shutdownDate: null });
  } finally {
    restore();
  }
  restore = mockFetch(
    [],
    404,
    JSON.stringify({ error: { message: "no such model" } }),
  );
  try {
    const r = await fetchModelShutdown("k", "m");
    assert(r.error?.includes("404"));
  } finally {
    restore();
  }
  const original = globalThis.fetch;
  globalThis.fetch =
    (() => Promise.reject(new Error("offline"))) as typeof fetch;
  try {
    assert((await fetchModelShutdown("k", "m")).error?.includes("offline"));
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("generate with liveLifecycleCheck refuses on a live shutdown date before billing", async () => {
  const repoDir = await Deno.makeTempDir();
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    200,
    JSON.stringify({ id: "x", shutdown_date: "2020-01-01" }),
  );
  try {
    const { ctx } = fakeContext(repoDir);
    ctx.globalArgs.liveLifecycleCheck = true;
    await assertRejects(
      () =>
        methods.generate.execute(
          parseArgs("generate", { prompt: "p", model: "gpt-image-9-example" }),
          ctx,
        ),
      Error,
      "2020-01-01",
    );
  } finally {
    restore();
    await Deno.remove(repoDir, { recursive: true });
  }
  assertEquals(calls.length, 1);
  assert(calls[0].url.includes("/v1/models/gpt-image-9-example"));
});

Deno.test("a failed live lookup does not block generate", async () => {
  const repoDir = await Deno.makeTempDir();
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    urls.push(url);
    if (url.includes("/v1/models/")) {
      return Promise.resolve(new Response("{}", { status: 500 }));
    }
    return Promise.resolve(
      new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] })),
    );
  }) as typeof fetch;
  try {
    const { ctx, writes } = fakeContext(repoDir);
    ctx.globalArgs.liveLifecycleCheck = true;
    await methods.generate.execute(parseArgs("generate", { prompt: "p" }), ctx);
    assertEquals(writes.length, 1);
  } finally {
    globalThis.fetch = original;
    await Deno.remove(repoDir, { recursive: true });
  }
  assertEquals(urls.length, 2);
  assert(urls[1].endsWith("/v1/images/generations"));
});

Deno.test("resolveOutputOptions sends only set fields and enforces format pairings", () => {
  assertEquals(resolveOutputOptions({}), {});
  assertEquals(
    resolveOutputOptions({
      complexity: "low",
      outputFormat: "gif",
      frameCount: 4,
      frameDurationMs: 100,
      moderation: "auto",
    }),
    {
      complexity: "low",
      output_format: "gif",
      frame_count: 4,
      frame_duration_ms: 100,
      moderation: "auto",
    },
  );
  assertEquals(
    resolveOutputOptions({ outputFormat: "webp", outputCompression: 80 }),
    { output_format: "webp", output_compression: 80 },
  );
  assertThrows(
    () => resolveOutputOptions({ outputCompression: 50 }),
    Error,
    "jpeg or webp",
  );
  assertThrows(() => resolveOutputOptions({ frameCount: 4 }), Error, "gif");
  assertThrows(
    () => resolveOutputOptions({ outputFormat: "png", svgModel: "m" }),
    Error,
    "svg",
  );
});

Deno.test("argument schemas bound the new fields", () => {
  for (
    const bad of [
      { complexity: "extreme" },
      { outputFormat: "bmp" },
      { frameCount: 1 },
      { frameCount: 17 },
      { frameDurationMs: 10 },
      { outputCompression: 101 },
      { moderation: "off" },
    ]
  ) {
    assertThrows(() => parseArgs("generate", { prompt: "x", ...bad }));
  }
  assertEquals(parseArgs("generate", { prompt: "x" }).moderation, undefined);
  assertEquals(
    parseArgs("edit", { prompt: "x", imagePath: "/a.png", moderation: "low" })
      .moderation,
    "low",
  );
});

Deno.test("pickOutputFormat prefers the reported format, then the requested one", () => {
  assertEquals(pickOutputFormat("svg", "png"), "svg");
  assertEquals(pickOutputFormat(undefined, "gif"), "gif");
  assertEquals(pickOutputFormat("weird", "jpeg"), "jpeg");
  assertEquals(pickOutputFormat(), "png");
});

Deno.test("generate saves SVG output with an .svg extension and sends svg.model", async () => {
  const repoDir = await Deno.makeTempDir();
  const calls: Captured[] = [];
  const svgB64 = btoa("<svg xmlns='http://www.w3.org/2000/svg'/>");
  const restore = mockFetch(
    calls,
    200,
    JSON.stringify({ output_format: "svg", data: [{ b64_json: svgB64 }] }),
  );
  try {
    const { ctx, writes } = fakeContext(repoDir);
    await methods.generate.execute(
      parseArgs("generate", {
        prompt: "icon",
        model: "gpt-image-2.6-flare",
        outputFormat: "svg",
        svgModel: "svg-author-example",
        complexity: "medium",
      }),
      ctx,
    );
    const body = JSON.parse(String(calls[0].init?.body));
    assertEquals(body.output_format, "svg");
    assertEquals(body.svg, { model: "svg-author-example" });
    assertEquals(body.complexity, "medium");
    assertEquals(body.moderation, undefined);
    const path = String(writes[0].data.filePath);
    assert(path.endsWith(".svg"));
    assertEquals(writes[0].data.outputFormat, "svg");
    assert((await Deno.readTextFile(path)).startsWith("<svg"));
  } finally {
    restore();
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("edit sends markup, moderation and GIF fields as multipart and saves a .gif", async () => {
  const repoDir = await Deno.makeTempDir();
  const src = `${repoDir}/src.png`;
  const markup = `${repoDir}/markup.png`;
  const png = Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));
  await Deno.writeFile(src, png);
  await Deno.writeFile(markup, png);
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    200,
    JSON.stringify({ output_format: "gif", data: [{ b64_json: PNG_B64 }] }),
  );
  try {
    const { ctx, writes } = fakeContext(repoDir);
    await methods.edit.execute(
      parseArgs("edit", {
        prompt: "animate",
        imagePath: src,
        markupPath: markup,
        moderation: "low",
        outputFormat: "gif",
        frameCount: 6,
      }),
      ctx,
    );
    const form = calls[0].init?.body as FormData;
    assert(form.get("markup") instanceof Blob);
    assertEquals(form.get("moderation"), "low");
    assertEquals(form.get("output_format"), "gif");
    assertEquals(form.get("frame_count"), "6");
    assertEquals(form.get("svg[model]"), null);
    assert(String(writes[0].data.filePath).endsWith(".gif"));
  } finally {
    restore();
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("edit refuses a non-PNG markup file before calling the API", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls);
  try {
    const { ctx } = fakeContext("/tmp");
    await assertRejects(
      () =>
        methods.edit.execute(
          parseArgs("edit", {
            prompt: "x",
            imagePath: "/a.png",
            markupPath: "/m.jpg",
          }),
          ctx,
        ),
      Error,
      "transparent .png",
    );
  } finally {
    restore();
  }
  assertEquals(calls.length, 0);
});

Deno.test("summarizeImageModels filters image models and compares with the table", () => {
  const s = summarizeImageModels(
    [
      { id: "gpt-5", created: 1, owned_by: "system" },
      {
        id: "gpt-image-2",
        created: 2,
        owned_by: "system",
        shutdown_date: "2027-02-10",
      },
      {
        id: "gpt-image-2.6-flare",
        created: 3,
        owned_by: "system",
        shutdown_date: null,
      },
      {
        id: "gpt-image-2.5-flare",
        created: 4,
        owned_by: "system",
        shutdown_date: "2027-06-01",
      },
      {
        id: "gpt-image-7-example",
        created: 5,
        owned_by: "system",
        shutdown_date: "2026-01-01",
      },
      { id: "dall-e-3", created: 6, owned_by: "system" },
    ],
    "2026-12-14",
  );
  assertEquals(s.count, 5);
  const by = Object.fromEntries(s.models.map((m) => [m.id, m]));
  assertEquals(by["gpt-image-2"].status, "shutdown-announced");
  assertEquals(by["gpt-image-2"].tableDisagrees, false);
  assertEquals(by["gpt-image-2.6-flare"].status, "active");
  assertEquals(by["gpt-image-2.5-flare"].tableDisagrees, true);
  assertEquals(by["gpt-image-7-example"].known, false);
  assertEquals(by["gpt-image-7-example"].status, "shut-down");
  assertEquals(by["dall-e-3"].status, "shut-down");
  assert(s.knownNotVisible.includes("gpt-image-1"));
  assert(!s.knownNotVisible.includes("gpt-image-2"));
  assert(isImageModelId("chatgpt-image-latest"));
  assert(!isImageModelId("gpt-5-imagination"));
});

Deno.test("listImageModels writes the summary as imageModels", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    200,
    JSON.stringify({
      data: [{
        id: "gpt-image-2.6-sunburst",
        created: 1,
        owned_by: "system",
        shutdown_date: null,
      }],
    }),
  );
  try {
    const { ctx, writes } = fakeContext("/tmp");
    await methods.listImageModels.execute(
      parseArgs("listImageModels", { today: "2026-12-14" }),
      ctx,
    );
    assertEquals(calls[0].url, "https://api.openai.com/v1/models");
    assertEquals(writes[0].spec, "imageModels");
    assertEquals(writes[0].name, "image-models");
    assertEquals((writes[0].data.models as unknown[]).length, 1);
  } finally {
    restore();
  }
});

Deno.test("edit keeps an explicit size and generate records a revised prompt", async () => {
  const repoDir = await Deno.makeTempDir();
  const imagePath = `${repoDir}/source.png`;
  await Deno.writeFile(
    imagePath,
    Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0)),
  );
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    200,
    JSON.stringify({
      data: [{ b64_json: PNG_B64, revised_prompt: "a revised prompt" }],
    }),
  );
  const { ctx, writes } = fakeContext(repoDir);
  try {
    await methods.edit.execute(
      parseArgs("edit", { prompt: "crop", imagePath, size: "1024x1024" }),
      ctx,
    );
    await methods.generate.execute(
      parseArgs("generate", { prompt: "a test image" }),
      ctx,
    );
  } finally {
    restore();
    await Deno.remove(repoDir, { recursive: true });
  }
  assertEquals((calls[0].init?.body as FormData).get("size"), "1024x1024");
  assertEquals(writes[0].data.size, "1024x1024");
  assertEquals(writes[0].data.revisedPrompt, "a revised prompt");
  assertEquals(writes[1].data.revisedPrompt, "a revised prompt");
});

Deno.test("resolveImageParams defaults edit to auto and generate to 1536x1024", () => {
  assertEquals(
    resolveImageParams(
      "gpt-image-2.6-sunburst",
      "edit",
      undefined,
      undefined,
      "2026-12-14",
    ).size,
    "auto",
  );
  assertEquals(
    resolveImageParams(
      "gpt-image-2.6-sunburst",
      "generate",
      undefined,
      undefined,
      "2026-12-14",
    ).size,
    "1536x1024",
  );
});

Deno.test("listImageModels surfaces a non-2xx response without writing data", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    401,
    JSON.stringify({ error: { message: "Incorrect API key provided" } }),
  );
  const { ctx, writes } = fakeContext("/tmp");
  try {
    await assertRejects(
      () =>
        methods.listImageModels.execute(
          parseArgs("listImageModels", { today: "2026-12-14" }),
          ctx,
        ),
      Error,
      "Incorrect API key",
    );
  } finally {
    restore();
  }
  assertEquals(calls.length, 1);
  assertEquals(writes.length, 0);
});

Deno.test("listImageModels refuses a 200 body with no data array or non-JSON", async () => {
  for (
    const body of [JSON.stringify({ object: "list" }), "<html>oops</html>"]
  ) {
    const calls: Captured[] = [];
    const restore = mockFetch(calls, 200, body);
    const { ctx, writes } = fakeContext("/tmp");
    try {
      await assertRejects(
        () =>
          methods.listImageModels.execute(
            parseArgs("listImageModels", { today: "2026-12-14" }),
            ctx,
          ),
        Error,
        "/v1/models returned",
      );
    } finally {
      restore();
    }
    assertEquals(writes.length, 0);
  }
});

Deno.test("outputName is restricted to a safe file-name segment", () => {
  for (
    const bad of ["../x", "a/b", "..", ".hidden", "a..b", "", "x".repeat(65)]
  ) {
    assertEquals(
      ArgSchemasForTest.generate.safeParse({ prompt: "p", outputName: bad })
        .success,
      false,
      bad,
    );
  }
  for (const ok of ["generated", "hero-1", "v1.2_final"]) {
    assertEquals(
      ArgSchemasForTest.generate.safeParse({ prompt: "p", outputName: ok })
        .success,
      true,
      ok,
    );
  }
});
