import { z } from "npm:zod@4.3.6";

const GlobalArgsSchema = z.object({
  apiKey: z
    .string()
    .meta({ sensitive: true })
    .describe(
      "OpenAI API key. Use: ${{ vault.get('openai', 'api-key') }}",
    ),
  liveLifecycleCheck: z
    .boolean()
    .default(true)
    .describe(
      "Before each generate or edit, read the model's shutdown_date from GET /v1/models/{model} and merge it with the built-in lifecycle table, so newly announced shutdowns (and those of models the table does not know) warn before the date and are refused on or after it. A failed lookup never blocks the request. Set false to skip the extra call.",
    ),
});

const GPT_QUALITIES = ["low", "medium", "high", "auto"] as const;
const GPT_25_QUALITIES = [...GPT_QUALITIES, "xhigh", "max"] as const;
const STANDARD_SIZES = ["1024x1024", "1536x1024", "1024x1536", "auto"] as const;

interface KnownImageModel {
  /** Standard sizes, or "flexible" for any valid WIDTHxHEIGHT. */
  sizes: readonly string[] | "flexible";
  qualities: readonly string[];
  defaultSize: string;
  defaultQuality: string;
  supportsEdit: boolean;
  /** Shutdown date (YYYY-MM-DD) from OpenAI's deprecations page, if announced. */
  shutdown?: string;
  replacement?: string;
}

/**
 * Size, quality and lifecycle facts for the image models this extension
 * knows about, from the OpenAI spec, image generation guide and
 * deprecations page (checked 2026-12-14). This is the offline fallback: when
 * `liveLifecycleCheck` is on, a `shutdown_date` read from GET /v1/models/{id}
 * takes precedence. The `model` argument is a free string: a model listed here
 * (or a dated snapshot of one, e.g. `gpt-image-2.5-flare-2026-09-08`) is
 * validated and defaulted locally; any other identifier passes through so
 * the API does the validation. Update this table as OpenAI announces
 * shutdowns: https://developers.openai.com/api/docs/deprecations
 */
export const KNOWN_IMAGE_MODELS: Record<string, KnownImageModel> = {
  "gpt-image-2.6-flare": {
    sizes: "flexible",
    qualities: GPT_25_QUALITIES,
    defaultSize: "1536x1024",
    defaultQuality: "high",
    supportsEdit: true,
  },
  "gpt-image-2.6-sunburst": {
    sizes: "flexible",
    qualities: GPT_25_QUALITIES,
    defaultSize: "1536x1024",
    defaultQuality: "high",
    supportsEdit: true,
  },
  "gpt-image-2.5-flare": {
    sizes: "flexible",
    qualities: GPT_25_QUALITIES,
    defaultSize: "1536x1024",
    defaultQuality: "high",
    supportsEdit: true,
  },
  "gpt-image-2.5-sunburst": {
    sizes: "flexible",
    qualities: GPT_25_QUALITIES,
    defaultSize: "1536x1024",
    defaultQuality: "high",
    supportsEdit: true,
  },
  "gpt-image-2": {
    sizes: "flexible",
    qualities: GPT_QUALITIES,
    defaultSize: "1536x1024",
    defaultQuality: "high",
    supportsEdit: true,
    shutdown: "2027-02-10",
    replacement: "gpt-image-2.6-sunburst or gpt-image-2.6-flare",
  },
  "gpt-image-1.5": {
    sizes: STANDARD_SIZES,
    qualities: GPT_QUALITIES,
    defaultSize: "1536x1024",
    defaultQuality: "high",
    supportsEdit: true,
    shutdown: "2026-12-01",
    replacement: "gpt-image-2.6-sunburst or gpt-image-2.6-flare",
  },
  "gpt-image-1-mini": {
    sizes: STANDARD_SIZES,
    qualities: GPT_QUALITIES,
    defaultSize: "1536x1024",
    defaultQuality: "high",
    supportsEdit: true,
    shutdown: "2026-12-01",
    replacement: "gpt-image-2.6-sunburst or gpt-image-2.6-flare",
  },
  "chatgpt-image-latest": {
    sizes: STANDARD_SIZES,
    qualities: GPT_QUALITIES,
    defaultSize: "1536x1024",
    defaultQuality: "high",
    supportsEdit: true,
    shutdown: "2026-12-01",
    replacement: "gpt-image-2.6-sunburst or gpt-image-2.6-flare",
  },
  "gpt-image-1": {
    sizes: STANDARD_SIZES,
    qualities: GPT_QUALITIES,
    defaultSize: "1536x1024",
    defaultQuality: "high",
    supportsEdit: true,
    shutdown: "2026-10-23",
    replacement: "gpt-image-2.5-sunburst or gpt-image-2.5-flare",
  },
};

/** Models OpenAI has already shut down; requests fail locally, before billing. */
export const RETIRED_IMAGE_MODELS: Record<string, string> = {
  "dall-e-2": "2026-05-12",
  "dall-e-3": "2026-05-12",
};

/** Fast everyday generation; same price as sunburst. */
export const DEFAULT_GENERATE_MODEL = "gpt-image-2.5-flare";
/** OpenAI's recommendation where editing precision matters most. */
export const DEFAULT_EDIT_MODEL = "gpt-image-2.5-sunburst";

/** Known entry for a model id, matching dated snapshots to their family. */
function lookupModel(model: string): KnownImageModel | undefined {
  return KNOWN_IMAGE_MODELS[model] ??
    KNOWN_IMAGE_MODELS[model.replace(/-\d{4}-\d{2}-\d{2}$/, "")];
}

/**
 * Flexible-size models accept WIDTHxHEIGHT with both edges divisible by 16,
 * an aspect ratio between 1:3 and 3:1, and at most 3840x2160 (spec, 2026-10).
 */
function validFlexibleSize(size: string): boolean {
  if (size === "auto") return true;
  const m = size.match(/^(\d+)x(\d+)$/);
  if (!m) return false;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (w < 16 || h < 16 || w % 16 !== 0 || h % 16 !== 0) return false;
  if (w / h > 3 || h / w > 3) return false;
  return Math.max(w, h) <= 3840 && w * h <= 3840 * 2160;
}

/** Replacement hint for a model whose shutdown came only from the live API. */
const GENERIC_REPLACEMENT =
  "a current GPT image model (see https://developers.openai.com/api/docs/deprecations)";

/**
 * Resolve the size/quality fields to send for a model, refusing retired and
 * shut-down models before any request is made. Known models are validated
 * and defaulted; unknown models get only the fields the caller set (unset
 * fields are omitted, never sent as null). `liveShutdown` is the model's
 * `shutdown_date` from GET /v1/models/{id}, when one was read: a date there
 * overrides the built-in table and also applies to models the table does not
 * know; `null` or `undefined` leaves the table in charge. `notice` carries an
 * upcoming shutdown warning for the caller to log. `response_format` is never
 * sent: OpenAI deprecated it, and GPT image models always return base64.
 */
export function resolveImageParams(
  model: string,
  method: "generate" | "edit",
  size?: string,
  quality?: string,
  today: string = new Date().toISOString().slice(0, 10),
  liveShutdown?: string | null,
): { size?: string; quality?: string; notice?: string } {
  const retired = RETIRED_IMAGE_MODELS[model] ??
    RETIRED_IMAGE_MODELS[model.replace(/-\d{4}-\d{2}-\d{2}$/, "")];
  if (retired) {
    throw new Error(
      `${model} was shut down by OpenAI on ${retired}. Use ${DEFAULT_GENERATE_MODEL} or ${DEFAULT_EDIT_MODEL}.`,
    );
  }
  const known = lookupModel(model);
  const shutdown = typeof liveShutdown === "string"
    ? liveShutdown
    : known?.shutdown;
  const replacement = known?.replacement ?? GENERIC_REPLACEMENT;
  if (shutdown && today >= shutdown) {
    throw new Error(
      `${model} was shut down by OpenAI on ${shutdown}. Use ${replacement}.`,
    );
  }
  const notice = shutdown
    ? `${model} shuts down on ${shutdown}; switch to ${replacement}.`
    : undefined;
  if (!known) return notice ? { size, quality, notice } : { size, quality };

  if (method === "edit" && !known.supportsEdit) {
    throw new Error(`Model ${model} does not support image edits.`);
  }
  // Edits default to auto so the output follows the source image's aspect
  // ratio (the endpoint's own default); a fixed default would silently
  // re-frame a square or portrait source and bill it at that size.
  const resolvedSize = size ?? (method === "edit" ? "auto" : known.defaultSize);
  const sizeOk = known.sizes === "flexible"
    ? validFlexibleSize(resolvedSize)
    : known.sizes.includes(resolvedSize);
  if (!sizeOk) {
    throw new Error(
      known.sizes === "flexible"
        ? `Size ${resolvedSize} is not valid for ${model}: use auto or WIDTHxHEIGHT with both edges divisible by 16, aspect ratio between 1:3 and 3:1, at most 3840x2160.`
        : `Size ${resolvedSize} is not valid for ${model}. Valid sizes: ${
          known.sizes.join(", ")
        }`,
    );
  }
  const resolvedQuality = quality ?? known.defaultQuality;
  if (!known.qualities.includes(resolvedQuality)) {
    throw new Error(
      `Quality ${resolvedQuality} is not valid for ${model}. Valid qualities: ${
        known.qualities.join(", ")
      }`,
    );
  }
  return { size: resolvedSize, quality: resolvedQuality, notice };
}

/** Matches an image model id in GET /v1/models (GPT image, ChatGPT image, DALL-E). */
const IMAGE_MODEL_ID = /(^|-)image(-|$)|^dall-e/;

/** `true` when a model id from GET /v1/models is an image model. */
export function isImageModelId(id: string): boolean {
  return IMAGE_MODEL_ID.test(id);
}

/**
 * Read one model's `shutdown_date` from GET /v1/models/{id}. Never throws:
 * any failure (network, 404 for a model the key cannot see, malformed date)
 * comes back as `error`, so a lifecycle lookup can never block a request.
 * `shutdownDate` is a YYYY-MM-DD string, or `null` when none is announced.
 */
export async function fetchModelShutdown(
  apiKey: string,
  modelId: string,
): Promise<{ shutdownDate?: string | null; error?: string }> {
  try {
    const resp = await fetch(
      `https://api.openai.com/v1/models/${encodeURIComponent(modelId)}`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!resp.ok) {
      return { error: openaiError(resp.status, await resp.text()).message };
    }
    const body = await resp.json() as { shutdown_date?: unknown };
    const raw = body?.shutdown_date;
    if (raw === undefined || raw === null) return { shutdownDate: null };
    if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      return { shutdownDate: raw };
    }
    return { error: `unexpected shutdown_date value: ${String(raw)}` };
  } catch (err) {
    return { error: `model lookup failed: ${String(err)}` };
  }
}

/** Output formats the Images API returns, mapped to the saved file extension. */
export const OUTPUT_EXTENSIONS: Record<string, string> = {
  png: "png",
  webp: "webp",
  jpeg: "jpg",
  gif: "gif",
  svg: "svg",
};

/** Optional request fields shared by generate and edit (camelCase as accepted). */
export interface OutputOptions {
  complexity?: string;
  outputFormat?: string;
  outputCompression?: number;
  frameCount?: number;
  frameDurationMs?: number;
  svgModel?: string;
  moderation?: string;
}

/**
 * Validate the optional output fields against the rules the spec states and
 * return the API field names to send. Only fields the caller set are
 * returned, so the API's own defaults apply otherwise. Per-model support
 * (which models accept complexity, GIF or SVG) is left to the API, which
 * also gates GIF and SVG by project access.
 */
export function resolveOutputOptions(
  o: OutputOptions,
): Record<string, string | number> {
  const fmt = o.outputFormat;
  if (
    o.outputCompression !== undefined && fmt !== "jpeg" && fmt !== "webp"
  ) {
    throw new Error(
      "outputCompression applies only with outputFormat jpeg or webp.",
    );
  }
  if (
    (o.frameCount !== undefined || o.frameDurationMs !== undefined) &&
    fmt !== "gif"
  ) {
    throw new Error(
      "frameCount and frameDurationMs apply only with outputFormat gif.",
    );
  }
  if (o.svgModel !== undefined && fmt !== "svg") {
    throw new Error("svgModel applies only with outputFormat svg.");
  }
  const out: Record<string, string | number> = {};
  if (o.complexity !== undefined) out.complexity = o.complexity;
  if (fmt !== undefined) out.output_format = fmt;
  if (o.outputCompression !== undefined) {
    out.output_compression = o.outputCompression;
  }
  if (o.frameCount !== undefined) out.frame_count = o.frameCount;
  if (o.frameDurationMs !== undefined) {
    out.frame_duration_ms = o.frameDurationMs;
  }
  if (o.moderation !== undefined) out.moderation = o.moderation;
  return out;
}

const modelArg = (fallback: string) =>
  z
    .string()
    .min(1)
    .default(fallback)
    .describe(
      `OpenAI image model (default ${fallback}). Known: ${
        Object.keys(KNOWN_IMAGE_MODELS).join(", ")
      }. Dated snapshots of these are accepted; other identifiers pass through to the API unvalidated. Retired models (${
        Object.keys(RETIRED_IMAGE_MODELS).join(", ")
      }) are refused.`,
    );

const SizeArg = z
  .string()
  .optional()
  .describe(
    "Image size. gpt-image-2 and the 2.5 and 2.6 models: auto or any WIDTHxHEIGHT with both edges divisible by 16, aspect ratio 1:3 to 3:1, up to 3840x2160 (generate defaults to 1536x1024; edit defaults to auto, which follows the source image's aspect ratio). Older GPT image models: 1024x1024, 1536x1024, 1024x1536, auto. Omitted for unknown models when unset.",
  );

const QualityArg = z
  .string()
  .optional()
  .describe(
    "Image quality: low, medium, high, auto (default high). The 2.5 and 2.6 models also take xhigh and max. Omitted for unknown models when unset.",
  );

/** Optional output and moderation fields shared by generate and edit. */
const OutputOptionArgs = {
  complexity: z
    .enum(["low", "medium", "high"])
    .optional()
    .describe(
      "Computation spent planning the image, independent of quality (GPT-Image-2.6 Sunburst and Flare; the model's default, high, applies when unset). Omitted when unset.",
    ),
  outputFormat: z
    .enum(["png", "webp", "jpeg", "gif", "svg"])
    .optional()
    .describe(
      "Returned image format (API default png). gif and svg need a supporting model and project access; svg needs a raster source for edits. The saved file extension follows the format the API reports. Omitted when unset.",
    ),
  outputCompression: z
    .number()
    .int()
    .min(0)
    .max(100)
    .optional()
    .describe(
      "Compression level 0-100 for jpeg or webp output only. Omitted when unset.",
    ),
  frameCount: z
    .number()
    .int()
    .min(2)
    .max(16)
    .optional()
    .describe(
      "GIF frames, 2-16 (API default 9). Only with outputFormat gif.",
    ),
  frameDurationMs: z
    .number()
    .int()
    .min(20)
    .optional()
    .describe(
      "Delay per GIF frame in milliseconds, at least 20 (API default 200, rounded to 10 ms). Only with outputFormat gif.",
    ),
  svgModel: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Model that authors SVG output (sent as svg.model). Only with outputFormat svg, and only when SVG model selection is enabled for the project; otherwise leave unset.",
    ),
  moderation: z
    .enum(["auto", "low"])
    .optional()
    .describe(
      "Content-filtering level: auto (standard) or low (less restrictive). Omitted when unset, so the API default (auto) applies.",
    ),
};

const GenerateArgsSchema = z.object({
  prompt: z.string().describe(
    "Text description of the image to generate",
  ),
  model: modelArg(DEFAULT_GENERATE_MODEL),
  size: SizeArg,
  quality: QualityArg,
  ...OutputOptionArgs,
  outputName: z
    .string()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
      "outputName must be 1-64 letters, digits, dot, dash or underscore, starting with a letter or digit (it becomes a file name)",
    )
    .refine((v) => !v.includes(".."), "outputName must not contain '..'")
    .default("generated")
    .describe("Name for the output data artifact"),
});

const EditArgsSchema = z.object({
  prompt: z
    .string()
    .describe("Text description of the edits to make"),
  imagePath: z
    .string()
    .describe("Absolute path to the source image file"),
  model: modelArg(DEFAULT_EDIT_MODEL),
  size: SizeArg,
  quality: QualityArg,
  markupPath: z
    .string()
    .optional()
    .describe(
      "Absolute path to a transparent PNG overlaid on the source image to guide the edit (markup-guided editing, GPT-Image-2.5 and 2.6). Must match the source image's dimensions and contain transparent pixels. Omitted when unset.",
    ),
  ...OutputOptionArgs,
  outputName: z
    .string()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
      "outputName must be 1-64 letters, digits, dot, dash or underscore, starting with a letter or digit (it becomes a file name)",
    )
    .refine((v) => !v.includes(".."), "outputName must not contain '..'")
    .default("edited")
    .describe("Name for the output data artifact"),
});

const ListModelsArgsSchema = z.object({
  outputName: z
    .string()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
      "outputName must be 1-64 letters, digits, dot, dash or underscore, starting with a letter or digit (it becomes a file name)",
    )
    .refine((v) => !v.includes(".."), "outputName must not contain '..'")
    .default("image-models")
    .describe("Name for the output data artifact"),
  today: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe(
      "Date (YYYY-MM-DD) to judge shutdown status against; defaults to today (UTC).",
    ),
});

/** One image model as listImageModels records it. */
export interface ImageModelSummary {
  id: string;
  created?: number;
  ownedBy?: string;
  /** Live `shutdown_date` from GET /v1/models, or null when none is announced. */
  shutdownDate: string | null;
  /** Shutdown date in the built-in table, when the model (or its family) is listed. */
  tableShutdown?: string;
  known: boolean;
  status: "active" | "shutdown-announced" | "shut-down";
  /** True when the live date and the table date are both set and differ, or only the live one is set for a known model. */
  tableDisagrees: boolean;
}

/**
 * Reduce a GET /v1/models `data` array to the image models, each with its
 * live shutdown date, the built-in table's date and a status as of `today`.
 * `knownNotVisible` lists table models the key cannot see (account-specific
 * availability, or models already removed). Pure, so it is unit-tested.
 */
export function summarizeImageModels(
  data: unknown[],
  today: string,
): {
  checkedAt: string;
  count: number;
  models: ImageModelSummary[];
  knownNotVisible: string[];
} {
  const models: ImageModelSummary[] = [];
  for (const raw of data) {
    const m = raw as {
      id?: unknown;
      created?: unknown;
      owned_by?: unknown;
      shutdown_date?: unknown;
    };
    if (typeof m?.id !== "string" || !isImageModelId(m.id)) continue;
    const shutdownDate = typeof m.shutdown_date === "string"
      ? m.shutdown_date
      : null;
    const known = lookupModel(m.id);
    const tableShutdown = known?.shutdown ??
      (RETIRED_IMAGE_MODELS[m.id] ??
        RETIRED_IMAGE_MODELS[m.id.replace(/-\d{4}-\d{2}-\d{2}$/, "")]);
    const effective = shutdownDate ?? tableShutdown;
    models.push({
      id: m.id,
      created: typeof m.created === "number" ? m.created : undefined,
      ownedBy: typeof m.owned_by === "string" ? m.owned_by : undefined,
      shutdownDate,
      tableShutdown,
      known: known !== undefined,
      status: !effective
        ? "active"
        : today >= effective
        ? "shut-down"
        : "shutdown-announced",
      tableDisagrees: known !== undefined && shutdownDate !== null &&
        shutdownDate !== known.shutdown,
    });
  }
  models.sort((x, y) => x.id.localeCompare(y.id));
  const visible = new Set(models.map((m) => m.id));
  return {
    checkedAt: new Date().toISOString(),
    count: models.length,
    models,
    knownNotVisible: Object.keys(KNOWN_IMAGE_MODELS).filter((id) =>
      !visible.has(id)
    ),
  };
}

interface MethodContext {
  globalArgs: z.infer<typeof GlobalArgsSchema>;
  repoDir: string;
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
}

/**
 * Large or max-quality images can take minutes, and OpenAI bills a request
 * even if the client gives up waiting, so the timeout only guards against a
 * truly hung connection; a premature abort would mean paying twice on retry.
 */
const REQUEST_TIMEOUT_MS = 600_000;

/** fetch with the image timeout, turning an abort into a clear, honest error. */
async function timedFetch(
  url: string,
  init: RequestInit,
  what: string,
): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new Error(
        `OpenAI ${what} timed out after ${
          REQUEST_TIMEOUT_MS / 1000
        }s. It may still complete and be billed; check usage before retrying.`,
      );
    }
    throw err;
  }
}

/**
 * Turn an OpenAI error response into a short, safe message: the parsed
 * error message and code (never the raw body, which can be an HTML page),
 * any API-key fragment masked, truncated, with 429/5xx marked retryable.
 */
export function openaiError(status: number, body: string): Error {
  let detail = body;
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string; code?: string };
    };
    if (typeof parsed.error?.message === "string") {
      detail = parsed.error.code
        ? `${parsed.error.message} (${parsed.error.code})`
        : parsed.error.message;
    }
  } catch {
    detail = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }
  detail = detail.replace(/sk-[A-Za-z0-9_*\-]+/g, "sk-…").slice(0, 500);
  const retry = status === 429 || status >= 500
    ? " Retryable: try again shortly."
    : "";
  return new Error(`OpenAI API error (${status}): ${detail}${retry}`);
}

/** Image bytes plus what the API reported about them. */
interface ImageResult {
  b64Json: string;
  revisedPrompt?: string;
  /** `output_format` from the response, when the API reports one. */
  outputFormat?: string;
}

/** Parse an Images API response, failing clearly on errors or missing data. */
async function parseImageResponse(response: Response): Promise<ImageResult> {
  if (!response.ok) {
    throw openaiError(response.status, await response.text());
  }
  const result = await response.json();
  const image = result?.data?.[0];
  if (!image?.b64_json) {
    // GPT image models always return base64; a URL-only response means a
    // model this extension cannot store. Fail clearly rather than at atob().
    throw new Error(
      "OpenAI returned no base64 image data (b64_json). Use a GPT image model.",
    );
  }
  return {
    b64Json: image.b64_json,
    revisedPrompt: image.revised_prompt,
    outputFormat: typeof result.output_format === "string"
      ? result.output_format
      : undefined,
  };
}

/**
 * The saved file's format: the format the API reports, else the one
 * requested, else png (the API default). Unknown formats fall back to the
 * request so a file is never mislabelled as PNG.
 */
export function pickOutputFormat(
  reported?: string,
  requested?: string,
): string {
  if (reported && OUTPUT_EXTENSIONS[reported]) return reported;
  if (requested && OUTPUT_EXTENSIONS[requested]) return requested;
  return "png";
}

/** Decode base64 image data, write it under .swamp/generated-images, return the path. */
async function saveImage(
  repoDir: string,
  outputName: string,
  b64Json: string,
  format: string,
): Promise<{ filePath: string; bytes: number }> {
  const imageBytes = Uint8Array.from(atob(b64Json), (c) => c.charCodeAt(0));
  const outputDir = `${repoDir}/.swamp/generated-images`;
  await Deno.mkdir(outputDir, { recursive: true });
  const filePath = `${outputDir}/${outputName}-${Date.now()}.${
    OUTPUT_EXTENSIONS[format] ?? "png"
  }`;
  await Deno.writeFile(filePath, imageBytes);
  return { filePath, bytes: imageBytes.length };
}

/**
 * The model's live `shutdown_date` when `liveLifecycleCheck` is on (the
 * default). A failed lookup is logged and ignored: the built-in table still
 * applies and the request goes ahead.
 */
async function liveShutdownFor(
  context: MethodContext,
  modelId: string,
): Promise<string | null | undefined> {
  if (context.globalArgs.liveLifecycleCheck === false) return undefined;
  const r = await fetchModelShutdown(context.globalArgs.apiKey, modelId);
  if (r.error) {
    context.logger.info(
      "Live lifecycle lookup for {model} skipped: {error}",
      { model: modelId, error: r.error },
    );
    return undefined;
  }
  return r.shutdownDate;
}

async function openaiImageRequest(
  apiKey: string,
  body: Record<string, unknown>,
): Promise<ImageResult> {
  const response = await timedFetch(
    "https://api.openai.com/v1/images/generations",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
    `image generation (${body.model})`,
  );

  return await parseImageResponse(response);
}

async function openaiEditRequest(
  apiKey: string,
  formData: FormData,
): Promise<ImageResult> {
  const response = await timedFetch(
    "https://api.openai.com/v1/images/edits",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: formData,
    },
    `image edit (${formData.get("model")})`,
  );

  return await parseImageResponse(response);
}

/**
 * `@dougschaefer/openai-image` model — image generation and editing via
 * OpenAI's image endpoints (gpt-image-2.5-flare for generation and
 * gpt-image-2.5-sunburst for edits by default; any image model identifier
 * is accepted, see KNOWN_IMAGE_MODELS). Generate produces an image from a
 * text prompt with size, quality, complexity and output-format controls.
 * Edit takes one source image (PNG, JPEG or WebP), an optional markup PNG
 * and a prompt, and returns a modified image. listImageModels reads the
 * image models the key can see with their live shutdown dates. Before each
 * request the model's live `shutdown_date` is merged with the built-in
 * lifecycle table (opt out with `liveLifecycleCheck: false`). The API key
 * comes from globalArguments (vault-resolved). Each result is saved under
 * .swamp/generated-images/ with the extension of its returned format and
 * recorded as an `image` data artifact pointing at that file.
 */
export const model = {
  type: "@dougschaefer/openai-image",
  version: "2026.12.14.2",
  globalArguments: GlobalArgsSchema,
  resources: {
    image: {
      description: "Generated or edited image",
      schema: z.object({
        prompt: z.string(),
        revisedPrompt: z.string().optional(),
        model: z.string(),
        size: z.string(),
        filePath: z.string(),
        outputFormat: z.string().optional(),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    imageModels: {
      description:
        "Image models visible to the API key, with live and built-in shutdown dates",
      schema: z.object({
        checkedAt: z.string(),
        count: z.number(),
        models: z.array(
          z.object({
            id: z.string(),
            created: z.number().optional(),
            ownedBy: z.string().optional(),
            shutdownDate: z.string().nullable(),
            tableShutdown: z.string().optional(),
            known: z.boolean(),
            status: z.enum(["active", "shutdown-announced", "shut-down"]),
            tableDisagrees: z.boolean(),
          }),
        ),
        knownNotVisible: z.array(z.string()),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  // globalArguments only gained an optional field with a default, so every
  // upgrade is a no-op; swamp still needs the chain so existing instances
  // are not stranded.
  upgrades: [
    {
      toVersion: "2026.10.06.1",
      description:
        "Model selection rework (2.5 defaults, shutdown handling); globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.1",
      description:
        "GPT-Image-2.6 models, live shutdown_date lifecycle, output formats, markup and moderation; edit now defaults size to auto (follows the source aspect) instead of 1536x1024; adds optional liveLifecycleCheck (default true)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  methods: {
    generate: {
      description:
        "Generate an image from a text prompt using an OpenAI image model (default gpt-image-2.5-flare).",
      labels: ["live"],
      arguments: GenerateArgsSchema,
      execute: async (
        args: z.infer<typeof GenerateArgsSchema>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const output = resolveOutputOptions(args);
        const params = resolveImageParams(
          args.model,
          "generate",
          args.size,
          args.quality,
          undefined,
          await liveShutdownFor(context, args.model),
        );

        if (params.notice) {
          context.logger.info("{notice}", { notice: params.notice });
        }
        context.logger.info("Generating image with {model}: {prompt}", {
          model: args.model,
          prompt: args.prompt.length > 80
            ? args.prompt.substring(0, 80) + "..."
            : args.prompt,
        });

        const body: Record<string, unknown> = {
          model: args.model,
          prompt: args.prompt,
          n: 1,
          ...output,
        };
        if (params.size) body.size = params.size;
        if (params.quality) body.quality = params.quality;
        if (args.svgModel) body.svg = { model: args.svgModel };

        const result = await openaiImageRequest(g.apiKey, body);
        const format = pickOutputFormat(result.outputFormat, args.outputFormat);
        const saved = await saveImage(
          context.repoDir,
          args.outputName,
          result.b64Json,
          format,
        );

        context.logger.info("Image saved to {path} ({size} bytes)", {
          path: saved.filePath,
          size: saved.bytes,
        });

        if (result.revisedPrompt) {
          context.logger.info("Revised prompt: {revised}", {
            revised: result.revisedPrompt,
          });
        }

        const handle = await context.writeResource(
          "image",
          args.outputName,
          {
            prompt: args.prompt,
            ...(result.revisedPrompt
              ? { revisedPrompt: result.revisedPrompt }
              : {}),
            model: args.model,
            size: params.size ?? "default",
            filePath: saved.filePath,
            outputFormat: format,
          },
        );

        return { dataHandles: [handle] };
      },
    },

    edit: {
      description:
        "Edit an existing image using a text prompt (default gpt-image-2.5-sunburst). Send an image file, optionally a markup PNG, and describe the changes.",
      labels: ["live"],
      arguments: EditArgsSchema,
      execute: async (
        args: z.infer<typeof EditArgsSchema>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const output = resolveOutputOptions(args);

        const ext = args.imagePath.toLowerCase().match(/\.(png|jpe?g|webp)$/)
          ?.[1];
        if (!ext) {
          throw new Error(
            `Source image must be a .png, .jpg, .jpeg or .webp file: ${args.imagePath}`,
          );
        }
        if (args.markupPath && !/\.png$/i.test(args.markupPath)) {
          throw new Error(
            `Markup must be a transparent .png file: ${args.markupPath}`,
          );
        }

        const params = resolveImageParams(
          args.model,
          "edit",
          args.size,
          args.quality,
          undefined,
          await liveShutdownFor(context, args.model),
        );

        if (params.notice) {
          context.logger.info("{notice}", { notice: params.notice });
        }
        context.logger.info("Editing image {path} with {model}: {prompt}", {
          model: args.model,
          path: args.imagePath,
          prompt: args.prompt.length > 80
            ? args.prompt.substring(0, 80) + "..."
            : args.prompt,
        });

        const mime = ext === "png"
          ? "image/png"
          : ext === "webp"
          ? "image/webp"
          : "image/jpeg";
        const imageData = await Deno.readFile(args.imagePath);
        const imageBlob = new Blob([imageData], { type: mime });

        const formData = new FormData();
        formData.append("image", imageBlob, `image.${ext}`);
        if (args.markupPath) {
          const markupData = await Deno.readFile(args.markupPath);
          formData.append(
            "markup",
            new Blob([markupData], { type: "image/png" }),
            "markup.png",
          );
        }
        formData.append("prompt", args.prompt);
        formData.append("model", args.model);
        formData.append("n", "1");
        if (params.size) formData.append("size", params.size);
        if (params.quality) formData.append("quality", params.quality);
        for (const [key, value] of Object.entries(output)) {
          formData.append(key, String(value));
        }
        if (args.svgModel) formData.append("svg[model]", args.svgModel);

        const result = await openaiEditRequest(g.apiKey, formData);
        const format = pickOutputFormat(result.outputFormat, args.outputFormat);
        const saved = await saveImage(
          context.repoDir,
          args.outputName,
          result.b64Json,
          format,
        );

        context.logger.info("Edited image saved to {path} ({size} bytes)", {
          path: saved.filePath,
          size: saved.bytes,
        });

        const handle = await context.writeResource(
          "image",
          args.outputName,
          {
            prompt: args.prompt,
            ...(result.revisedPrompt
              ? { revisedPrompt: result.revisedPrompt }
              : {}),
            model: args.model,
            size: params.size ?? "default",
            filePath: saved.filePath,
            outputFormat: format,
          },
        );

        return { dataHandles: [handle] };
      },
    },

    listImageModels: {
      description:
        "List the image models the API key can see (GET /v1/models) with each one's live shutdown_date, compared against the built-in lifecycle table. Read-only.",
      labels: ["live", "read-only"],
      arguments: ListModelsArgsSchema,
      execute: async (
        args: z.infer<typeof ListModelsArgsSchema>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing image models visible to the API key");
        const resp = await fetch("https://api.openai.com/v1/models", {
          headers: { Authorization: `Bearer ${context.globalArgs.apiKey}` },
          signal: AbortSignal.timeout(30_000),
        });
        if (!resp.ok) {
          throw openaiError(resp.status, await resp.text());
        }
        const text = await resp.text();
        let body: { data?: unknown } | null;
        try {
          body = JSON.parse(text);
        } catch {
          throw new Error(
            `OpenAI GET /v1/models returned a non-JSON body: ${
              text.slice(0, 200)
            }`,
          );
        }
        if (!Array.isArray(body?.data)) {
          throw new Error(
            "OpenAI GET /v1/models returned no data array; refusing to report an empty model list.",
          );
        }
        const summary = summarizeImageModels(
          body.data,
          args.today ?? new Date().toISOString().slice(0, 10),
        );
        context.logger.info(
          "{count} image models visible; {announced} with a shutdown date; {disagree} differ from the built-in table",
          {
            count: summary.count,
            announced: summary.models.filter((m) => m.shutdownDate).length,
            disagree: summary.models.filter((m) => m.tableDisagrees).length,
          },
        );
        const handle = await context.writeResource(
          "imageModels",
          args.outputName,
          { ...summary },
        );
        return { dataHandles: [handle] };
      },
    },
  },
  checks: {
    "openai-reachable": {
      description:
        "Verify the OpenAI API key is valid and the images endpoint is reachable before generating or editing.",
      labels: ["live"],
      appliesTo: ["generate", "edit"],
      execute: async (
        context: { globalArgs: z.infer<typeof GlobalArgsSchema> },
      ): Promise<{ pass: boolean; errors?: string[] }> => {
        try {
          const resp = await fetch("https://api.openai.com/v1/models", {
            headers: {
              Authorization: `Bearer ${context.globalArgs.apiKey}`,
            },
            signal: AbortSignal.timeout(15_000),
          });
          if (!resp.ok) {
            return {
              pass: false,
              errors: [openaiError(resp.status, await resp.text()).message],
            };
          }
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [`OpenAI API unreachable: ${String(err)}`],
          };
        }
      },
    },
  },
};

/** Argument schemas, exported for unit tests only. */
export const ArgSchemasForTest = {
  generate: GenerateArgsSchema,
  edit: EditArgsSchema,
};
