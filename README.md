# OpenAI Image Extension for Swamp

A swamp extension that generates and edits images through the OpenAI API, using
OpenAI's GPT image models (gpt-image-2.5-flare for generation and
gpt-image-2.5-sunburst for edits by default, with the GPT-Image-2.6 models
available by name). It runs locally, stores credentials in a swamp vault, and
writes output images to disk (PNG unless you ask for another format) where other
swamp models and workflows can reference them.

The extension covers three operations: generating images from text prompts,
editing existing images by sending a reference image alongside a text
description of the changes you want, and listing the image models your key can
see together with their announced shutdown dates. Generate and edit support
model selection, configurable output dimensions, quality tiers, complexity,
alternative output formats (WebP, JPEG, animated GIF and SVG) and the moderation
level. Generated images are saved to `.swamp/generated-images/` and tracked as
swamp data artifacts with full version history.

## Prerequisites

The extension calls OpenAI's billed image endpoints directly, so it needs a
funded OpenAI account alongside a working swamp repository.

- An OpenAI API account with credits
  ([platform.openai.com](https://platform.openai.com))
- An API key with image generation permissions
- Swamp installed and a repository initialized

The gpt-image models may require organization verification or a minimum usage
tier on your OpenAI account. New accounts may need to wait a few minutes after
adding credits for rate limits to propagate.

## Installation

The extension installs from the swamp registry.

```bash
swamp extension pull @dougschaefer/openai-image
```

## Setup

Create a vault and store your API key:

```bash
swamp vault create local_encryption openai
swamp vault put openai api-key
```

The `put` command will prompt for the key value with hidden input. You can also
pipe it from stdin for scripts:

```bash
echo "$OPENAI_API_KEY" | swamp vault put openai api-key
```

Create a model instance wired to the vault:

```bash
swamp model create @dougschaefer/openai-image image-gen \
  --global-arg 'apiKey=${{ vault.get("openai", "api-key") }}'
```

## Usage

The examples below assume the `image-gen` instance from the setup section and
walk through generating, editing and listing models, then cover the optional
output fields and how model selection and lifecycle checks work.

### Generate an Image

A generate call needs only a prompt; here the size and quality are set
explicitly to the generate defaults so the request reads clearly.

```bash
swamp model method run image-gen generate --input '{
  "prompt": "A clean corporate blog header with abstract geometric shapes in dark blue and teal, no text",
  "size": "1536x1024",
  "quality": "high"
}'
```

The image is saved to `.swamp/generated-images/` and the file path is recorded
in the data artifact. You can retrieve the path and metadata with:

```bash
swamp data query 'model("image-gen") && name == "generated"' --select content
```

### Edit an Existing Image

Send a reference image and describe the changes:

```bash
swamp model method run image-gen edit --input '{
  "prompt": "Change the background color to dark navy blue",
  "imagePath": "/absolute/path/to/source.png"
}'
```

The source image can be PNG, JPEG or WebP. The edited image is saved as a new
file under `.swamp/generated-images/`; the original is not modified.

For a markup-guided edit (supported on the GPT-Image-2.5 and 2.6 models), draw
your annotations on a transparent PNG the same size as the source image and pass
it as `markupPath`. OpenAI overlays it on the source to steer the edit.

```bash
swamp model method run image-gen edit --input '{
  "prompt": "Replace the circled logo with a plain wordmark",
  "imagePath": "/absolute/path/to/source.png",
  "markupPath": "/absolute/path/to/markup.png",
  "model": "gpt-image-2.6-sunburst"
}'
```

### Output Options

Generate and edit take the same optional output fields. Each is sent only when
you set it, so OpenAI's own defaults apply otherwise.

| Field               | Values                              | Notes                                                                         |
| ------------------- | ----------------------------------- | ----------------------------------------------------------------------------- |
| `complexity`        | `low`, `medium`, `high`             | Planning effort, independent of `quality` (GPT-Image-2.6; API default `high`) |
| `outputFormat`      | `png`, `webp`, `jpeg`, `gif`, `svg` | `gif` and `svg` need a supporting model and project access                    |
| `outputCompression` | 0-100                               | `jpeg` or `webp` only                                                         |
| `frameCount`        | 2-16                                | `gif` only (API default 9)                                                    |
| `frameDurationMs`   | 20 or more                          | `gif` only (API default 200)                                                  |
| `svgModel`          | model id                            | `svg` only, and only when SVG model selection is enabled for your project     |
| `moderation`        | `auto`, `low`                       | Content-filtering level; the API default is `auto`                            |

I refuse the mismatched pairings locally (for example `frameCount` without
`outputFormat: "gif"`) so they never reach a billed request. The saved file
takes the extension of the format OpenAI reports back, falling back to the one
you requested, and the data artifact records it as `outputFormat`. I never set
`moderation` for you; leave it unset unless you have a reason to change the
filtering level.

### Model Selection

Both methods accept a `model` parameter, which is a free-form model identifier
rather than a fixed list. `generate` defaults to `gpt-image-2.5-flare`, OpenAI's
fastest high-quality model, and `edit` defaults to `gpt-image-2.5-sunburst`,
which OpenAI recommends where editing precision matters most. The two cost the
same. The extension keeps a small table of models it knows the size, quality and
lifecycle of; for those it fills in defaults and rejects invalid combinations
before any request is sent, and dated snapshots (for example
`gpt-image-2.5-flare-2026-09-08`) are matched to their family. Any other
identifier is passed straight through to the API, which does the validation; for
those models `size` and `quality` are only sent when you set them.

| Model                    | Sizes    | Qualities                                       | Shutdown       |
| ------------------------ | -------- | ----------------------------------------------- | -------------- |
| `gpt-image-2.6-flare`    | flexible | `low`, `medium`, `high`, `xhigh`, `max`, `auto` | none announced |
| `gpt-image-2.6-sunburst` | flexible | `low`, `medium`, `high`, `xhigh`, `max`, `auto` | none announced |
| `gpt-image-2.5-flare`    | flexible | `low`, `medium`, `high`, `xhigh`, `max`, `auto` | none announced |
| `gpt-image-2.5-sunburst` | flexible | `low`, `medium`, `high`, `xhigh`, `max`, `auto` | none announced |
| `gpt-image-2`            | flexible | `low`, `medium`, `high`, `auto`                 | 2027-02-10     |
| `gpt-image-1.5`          | standard | `low`, `medium`, `high`, `auto`                 | 2026-12-01     |
| `gpt-image-1-mini`       | standard | `low`, `medium`, `high`, `auto`                 | 2026-12-01     |
| `chatgpt-image-latest`   | standard | `low`, `medium`, `high`, `auto`                 | 2026-12-01     |
| `gpt-image-1`            | standard | `low`, `medium`, `high`, `auto`                 | 2026-10-23     |

_Flexible_ sizes are `auto` or any `WIDTHxHEIGHT` with both edges divisible by
16, an aspect ratio between 1:3 and 3:1, and at most `3840x2160` (above
`2560x1440` is experimental). _Standard_ sizes are `1024x1024`, `1536x1024`,
`1024x1536` and `auto`. For every known model, `generate` defaults to
`1536x1024` and `edit` defaults to `auto`, which follows the source image's
aspect ratio, so a square or portrait source is never re-framed to 3:2 unless
you ask for it. Both default to `high` quality.

```bash
swamp model method run image-gen generate --input '{
  "prompt": "...",
  "model": "gpt-image-2.5-sunburst",
  "size": "2560x1440",
  "quality": "max"
}'
```

The `model` and `size` fields recorded in the data artifact are the values
actually sent. When an unknown model is used without a `size`, the artifact
records `default`.

A model with an announced shutdown logs a warning naming its replacement until
the shutdown date, and is refused locally from that date on, so a request is
never billed against a model that no longer exists. Before each generate or edit
I read the model's `shutdown_date` from OpenAI's `GET /v1/models/{model}` and
let it override the table above, which means a newly announced shutdown is
picked up without a new release, and it also covers models the table does not
know. The table stays as the offline fallback: if the lookup fails for any
reason the request goes ahead on the table's facts alone. Set the global
argument `liveLifecycleCheck` to `false` to skip the extra call. DALL-E 2 and
DALL-E 3 were shut down on 2026-05-12 and are always refused. The extension
never sends `response_format`: OpenAI deprecated it, and GPT image models always
return base64.

### List Image Models

`listImageModels` is read-only. It lists the image models your key can see, each
with its live `shutdown_date`, the table's date, a status (`active`,
`shutdown-announced` or `shut-down`) and a `tableDisagrees` flag, plus the table
models your key cannot see. Run it before a release, or on a schedule, to spot
lifecycle changes and account-specific availability.

```bash
swamp model method run image-gen listImageModels
swamp data query 'model("image-gen") && name == "image-models"' --select content
```

## Methods

The model exposes three methods, two of which make billed requests and one that
only reads model metadata.

| Method            | Description                                                          |
| ----------------- | -------------------------------------------------------------------- |
| `generate`        | Create an image from a text prompt                                   |
| `edit`            | Modify an existing image using a text prompt and reference image     |
| `listImageModels` | Read-only: image models visible to the key, with live shutdown dates |

## Cost

OpenAI charges per image, and the price depends on the model, size, and quality
you choose. `high` quality at `1536x1024` (the generate default for the
gpt-image models) is the most expensive of the standard options, and `xhigh`,
`max` and larger flexible sizes on the 2.5 and 2.6 models cost more again; `low`
and `medium` cost far less. Prices change often, so check
[openai.com/api/pricing](https://openai.com/api/pricing) before running large
batches rather than relying on figures here.

## Quality and Testing

I have tested this extension against the OpenAI API in a production integration
lab, and I am solely responsible for this integration, as OpenAI does not
provide direct support for third-party swamp extensions.

## License

MIT. See [LICENSE](LICENSE.txt) for details.
