# Briarflow

Wiring LLM calls, prompt templates, image steps, and custom code by hand turns into fragile glue scripts fast. A renamed field or wrong input type only blows up halfway through a run, after you have already paid for model calls. Moving that same pipeline behind an HTTP endpoint or a visual editor usually means rebuilding it from scratch.

Briarflow is a typed, graph-based framework for AI pipelines. You wire typed nodes into flows that Briarflow type-checks before they run. Flows are plain JSON documents, so the same flow runs in-process inside your Node.js or TypeScript app, behind a REST and SSE API, or visually in Briarflow Studio.

![Briarflow Studio running a character portrait flow](docs/images/studio-portrait.png)

## 1. Add Briarflow to your project

Briarflow packages are currently at version `0.0.0` and are not published to the npm registry yet (publishing is planned). Today, you build local `.tgz` tarballs from a checkout of this repository and install them into your project.

Your project needs Node.js `>= 20.19` and ESM enabled (`"type": "module"` in `package.json`, or `.mjs` files). First, clone the repository and pack the packages:

```bash
git clone https://github.com/tahameg/briarflow.git
cd briarflow
npm install
npm run pack
```

`npm run pack` builds every package and writes one tarball per package into `./packed`:

```text
✓ @briarflow/authoring         briarflow-authoring-0.0.0.tgz
✓ briarflow                    briarflow-0.0.0.tgz
✓ @briarflow/core              briarflow-core-0.0.0.tgz
...
16 packages in /home/you/briarflow/packed
```

Next, install the tarballs into your own project in a single `npm install` command. The main `briarflow` package needs `@briarflow/core`, `@briarflow/authoring`, `@briarflow/runtime`, and `@briarflow/nodes-std`, plus any extra packs or stores you plan to use (here, `@briarflow/nodes-mock` for offline testing):

```bash
cd ../my-app
npm install ../briarflow/packed/briarflow-0.0.0.tgz \
  ../briarflow/packed/briarflow-core-0.0.0.tgz \
  ../briarflow/packed/briarflow-authoring-0.0.0.tgz \
  ../briarflow/packed/briarflow-runtime-0.0.0.tgz \
  ../briarflow/packed/briarflow-nodes-std-0.0.0.tgz \
  ../briarflow/packed/briarflow-nodes-mock-0.0.0.tgz
```

Pass every tarball you need in that one command so npm resolves them against each other. If one dependency is missing from the command, npm looks for it on the public registry and fails with a `404`.

Tarball filenames follow the pattern `briarflow-<name>-0.0.0.tgz`, such as `briarflow-storage-fs-0.0.0.tgz` or `briarflow-server-0.0.0.tgz`. You can add extra packages as you need them: `@briarflow/storage-fs` for files on disk, `@briarflow/storage-sqlite` for SQLite (uses native `better-sqlite3`), `@briarflow/server` for the HTTP API, `@briarflow/client` for the HTTP client, `@briarflow/nodes-anthropic`, `@briarflow/nodes-openai`, `@briarflow/nodes-image`, `@briarflow/python`, and `@briarflow/testing`. To install everything at once, run `npm install ../briarflow/packed/*.tgz` (this also pulls in `vitest` as a peer of `@briarflow/testing`).

TypeScript types ship inside the packages and work out of the box with `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, and `"strict": true`. Returning the wrong shape from a custom node's `run` function fails at compile time. Note that `@briarflow/editor-react` (the React graph canvas) is not packed yet and is only used inside this repository's Studio.

## 2. Build and run your first flow

To run a pipeline in process, you create a Briarflow instance with `createBriar`, create a context, and add a flow to it.

> [!NOTE]
> **Context:** A project document holding your flows, custom types, and variables. Briarflow stores an entire context as one JSON document.

Inside a context, you define a flow by declaring its typed inputs and outputs, adding nodes, wiring their ports together, and setting the run order.

> [!NOTE]
> **Flow:** A graph with typed inputs and outputs. Every flow starts at an input node (`flow.input`) and ends at an output node (`flow.output`).

Each step in a flow is a node, such as `mock.llm` or `anthropic.message`. You connect values between ports with data wires (`flow.connect`), and you tell Briarflow what order to run side-effecting steps with the execution line (`flow.line`).

> [!NOTE]
> **Execution line:** The order in which nodes with side effects run, set with `flow.line(...)`. Data wires (`flow.connect(...)`) only describe where values flow, not when side effects happen.

Save this as `01-quickstart.mjs`:

```js
import { createBriar } from "briarflow";
import { mockPack } from "@briarflow/nodes-mock";

const briar = createBriar({ packs: [mockPack] });

// A context is a project: it holds flows, types and variables.
const ctx = await briar.contexts.create({ name: "Demo" });

// A flow with one input and two outputs.
const flow = ctx.flows.create("Poster");
flow.inputs.add("topic", "string");
flow.outputs.add("caption", "string");
flow.outputs.add("poster", "Image");

// Two nodes: a (fake) language model and a (fake) image model.
const llm = flow.nodes.add("mock.llm");
const image = flow.nodes.add("mock.image");

// Data wires: which value goes where.
flow.connect(flow.input.port("topic"), llm.port("prompt"));
flow.connect(llm.port("text"), image.port("prompt"));
flow.connect(llm.port("text"), flow.output.port("caption"));
flow.connect(image.port("image"), flow.output.port("poster"));

// The execution line: the order in which side-effecting nodes run.
flow.line(flow.input, llm, image, flow.output);
await ctx.save();

const run = await briar.run(flow.id, { topic: "a lighthouse at dusk" });
const result = await run.result;
console.log(result.status);
console.log(result.outputs.caption);
console.log(result.outputs.poster.mime, result.outputs.poster.data);

await briar.close();
```

Run it with `node 01-quickstart.mjs`:

```text
succeeded
Mock reply cfa48a05: a lighthouse at dusk
image/svg+xml { mediaId: 'med_yjAHNRQWoCdR' }
```

Notice the `poster` output. Media outputs like `Image` are structs with the shape `{ data: { mediaId }, mime, name, size, width, height }`, and the raw bytes are stored and fetched separately by `mediaId`.

Briarflow ships with five primitive types (`int`, `float`, `bool`, `string`, `binary`), built-in structs like `Image` and `Text`, lists (`list<...>`), and optionals (`T?`). When writing custom nodes in code, you describe these with builders like `t.string()`, `t.int({ min, max })`, and `t.ref(...)`. See [Writing TypeScript nodes](docs/guides/writing-nodes.md) for the full type builder table.

## 3. Add your own node pack

Keep two terms apart here. An **npm package** is something you install with `npm install` (such as `@briarflow/nodes-mock` or your own published library). A **Briarflow node pack** is a JavaScript object created with `definePack` that you pass into `createBriar({ packs: [...] })`. An npm package can export one or more Briarflow node packs, or you can define a pack directly in a local file inside your app.

> [!NOTE]
> **Node pack:** A named bundle of node types (and optionally custom types) built with `definePack` and registered in `createBriar({ packs: [...] })`. Every node's type name starts with its pack's name, like `words.shout`. Briarflow always includes the standard pack (`briar`) unless you disable it.

Use `defineNode` and `definePack` from `@briarflow/core` to define your own steps. A node marked `pure: true` has no side effects, so it does not belong on `flow.line(...)`; Briarflow evaluates it automatically when a node on the line reads its output. Any non-pure node left off the execution line causes a validation error (`"... is not on the execution line, so it never runs"`).

Save this as `words-pack.mjs`:

```js
import { defineNode, definePack, t } from "@briarflow/core";

// A pure node: no side effects, so it needs no place on the execution line.
// It runs when a node on the line needs its value.
const shout = defineNode({
  type: "words.shout",
  title: "Shout",
  pure: true,
  inputs: {
    text: t.string(),
    marks: { type: t.int({ min: 0, max: 10 }), default: 1 },
  },
  outputs: { text: t.string() },
  run({ inputs }) {
    return { text: inputs.text.toUpperCase() + "!".repeat(inputs.marks) };
  },
});

// A node with side effects (here: a slow call). It sits on the execution line.
const slowEcho = defineNode({
  type: "words.slow_echo",
  title: "Slow echo",
  inputs: { text: t.string() },
  outputs: { text: t.string() },
  async run({ inputs, ctx }) {
    ctx.progress(0.5, "Thinking");
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { text: `echo: ${inputs.text}` };
  },
});

export const wordsPack = definePack({
  name: "words",
  version: "0.1.0",
  title: "Words",
  nodes: [shout, slowEcho],
});
```

Inside a node's `run` function, `ctx.progress(fraction, message?)` reports live progress and `ctx.signal` gives you an `AbortSignal` to forward to `fetch`. Nodes also accept options for `secrets`, `retry`, `timeoutMs`, `cache`, `concurrency`, and `pure` (see [Writing TypeScript nodes](docs/guides/writing-nodes.md)).

Now register `wordsPack` in a flow and watch its live events with `run.events()`. Notice that only `echo` goes on `flow.line(...)` because `shout` is pure. Save this as `02-own-pack.mjs`:

```js
import { createBriar } from "briarflow";
import { wordsPack } from "./words-pack.mjs";

const briar = createBriar({ packs: [wordsPack] });
const ctx = await briar.contexts.create({ name: "Words demo" });

const flow = ctx.flows.create("Shout and echo");
flow.inputs.add("text", "string");
flow.outputs.add("result", "string");

const shout = flow.nodes.add("words.shout");
const echo = flow.nodes.add("words.slow_echo");
flow.connect(flow.input.port("text"), shout.port("text"));
flow.connect(shout.port("text"), echo.port("text"));
flow.connect(echo.port("text"), flow.output.port("result"));
flow.line(flow.input, echo, flow.output);
await ctx.save();

const run = await briar.run(flow.id, { text: "hello" });
for await (const event of run.events()) {
  if (event.type === "node.progress") console.log("progress", event.nodeId, event.fraction, event.message);
  if (event.type === "node.completed") console.log("done    ", event.nodeId, event.outputs);
  if (event.type === "run.completed") console.log("result  ", event.result.status, event.result.outputs);
}
await briar.close();
```

Run it with `node 02-own-pack.mjs`:

```text
done     n_8OZP7xjCqqv9 { text: 'hello' }
done     n_5YR1jAUpr8hK { text: 'HELLO!' }
progress n_L9X10cy7zaN0 0.5 Thinking
done     n_L9X10cy7zaN0 { text: 'echo: HELLO!' }
done     n_zA7Y5rfooB9K { result: 'echo: HELLO!' }
result   succeeded { result: 'echo: HELLO!' }
```

`run.events()` is an `AsyncIterable` that yields `run.started`, `node.started`, `node.progress` (`nodeId`, `fraction` from 0 to 1, `message`), `node.retrying`, `node.completed` (`nodeId`, `outputs`, `cached`, `durationMs`), `node.failed`, `node.skipped`, and finally `run.completed` (`result`).

## 4. Handle invalid inputs and run options

By default, `await run.result` never throws. Instead, it resolves with a `status` of `"succeeded"`, `"failed"`, or `"cancelled"`, along with `outputs` or `error` (`{ code, message }`). If you prefer an exception on bad inputs or an invalid flow, pass `{ throwOnInvalid: true }`.

Save this as `03-invalid.mjs`:

```js
import { createBriar } from "briarflow";
import { wordsPack } from "./words-pack.mjs";

const briar = createBriar({ packs: [wordsPack] });
const ctx = await briar.contexts.create({ name: "x" });
const flow = ctx.flows.create("f");
flow.inputs.add("text", "string");
flow.outputs.add("result", "string");

const s = flow.nodes.add("words.shout");
flow.connect(flow.input.port("text"), s.port("text"));
flow.connect(s.port("text"), flow.output.port("result"));
flow.line(flow.input, flow.output);
await ctx.save();

const result = await (await briar.run(flow.id, { text: 42 })).result;
console.log(result.status, result.error.code);
console.log(result.error.message);

try {
  await briar.run(flow.id, { text: 42 }, { throwOnInvalid: true });
} catch (e) {
  console.log("threw", e.code, e.constructor.name);
}

await briar.close();
```

Run it with `node 03-invalid.mjs`:

```text
failed run.invalid_inputs
Flow "f" received 1 invalid input: inputs.text must be a string (got 42)
threw run.invalid_inputs BriarError
```

With `{ throwOnInvalid: true }`, Briarflow throws a `BriarError` with `code: "run.invalid_inputs"` or `"run.invalid_flow"`. `briar.run(flowId, inputs, options?)` also accepts `signal` (an `AbortSignal` to cancel the run), `timeoutMs` (a whole-run timeout), and `force: true` (skip cached node results and re-run every node). You can also cancel an active run directly with `run.cancel(reason?)`.

## 5. Swap in a real model

To call Claude instead of `mockPack`, install `briarflow-nodes-anthropic-0.0.0.tgz`, register `anthropicPack()`, and pass `envSecrets()` so Briarflow can read `ANTHROPIC_API_KEY` from the environment. The `anthropic.message` node takes `prompt` (and an optional `system` input) and outputs `text`.

Save this as `10-claude.mjs`:

```js
import { createBriar, envSecrets } from "briarflow";
import { anthropicPack } from "@briarflow/nodes-anthropic";

const briar = createBriar({
  packs: [anthropicPack()],
  secrets: envSecrets(), // reads ANTHROPIC_API_KEY from the environment
});

const ctx = await briar.contexts.create({ name: "Claude demo" });
const flow = ctx.flows.create("Tagline");
flow.inputs.add("product", "string");
flow.outputs.add("tagline", "string");

const claude = flow.nodes.add("anthropic.message");
flow.connect(flow.input.port("product"), claude.port("prompt"));
flow.connect(claude.port("text"), flow.output.port("tagline"));
flow.line(flow.input, claude, flow.output);
await ctx.save();

const result = await (await briar.run(flow.id, { product: "a quiet mechanical keyboard" })).result;
console.log(result.status, result.status === "succeeded" ? result.outputs.tagline : result.error.message);
await briar.close();
```

If you run `node 10-claude.mjs` without setting `ANTHROPIC_API_KEY`, Briarflow fails cleanly and tells you what is missing:

```text
failed Node Claude message failed: Node Claude message needs secret "ANTHROPIC_API_KEY". Set it in your secrets provider (e.g. env var ANTHROPIC_API_KEY).
```

For OpenAI, install `briarflow-nodes-openai-0.0.0.tgz` and register `openaiPack()` from `@briarflow/nodes-openai`, which provides `openai.text` and `openai.image` (in Briarflow Studio, OpenAI keys are set under Settings > OpenAI).

## 6. Save flows to disk and load flows from Studio

By default, `createBriar` keeps contexts in memory. Pass `FsContextStore` from `@briarflow/storage-fs` to save each context as `<contextId>.json` in a directory. `createBriar` accepts `store`, `blobs` (such as `new FsMediaStore({ dir })` for uploaded files), `packs`, `secrets`, and `std` (defaults to `true`). For the full SQLite setup used by the bundled server, check [apps/server/src/server.ts](apps/server/src/server.ts).

First, build and save a flow in one process (`04-save.mjs`):

```js
import { createBriar } from "briarflow";
import { FsContextStore } from "@briarflow/storage-fs";
import { wordsPack } from "./words-pack.mjs";

const briar = createBriar({
  store: new FsContextStore({ dir: "./data/contexts" }),
  packs: [wordsPack],
});

const ctx = await briar.contexts.create({ name: "Saved" });
const flow = ctx.flows.create("Shout");
flow.inputs.add("text", "string");
flow.outputs.add("result", "string");
const shout = flow.nodes.add("words.shout");
flow.connect(flow.input.port("text"), shout.port("text"));
flow.connect(shout.port("text"), flow.output.port("result"));
flow.line(flow.input, flow.output);
await ctx.save();

console.log(flow.id); // keep this id: it is how you run the flow later
await briar.close();
```

Running `node 04-save.mjs` prints the flow id (for example, `flow_ba7xtPIcKjpX`) and writes `data/contexts/ctx_....json`.

In a second process (`05-run-saved.mjs`), point `FsContextStore` at the same folder and run that flow by id:

```js
import { createBriar } from "briarflow";
import { FsContextStore } from "@briarflow/storage-fs";
import { wordsPack } from "./words-pack.mjs";

const briar = createBriar({
  store: new FsContextStore({ dir: "./data/contexts" }),
  packs: [wordsPack],
});

const flowId = process.argv[2];
const run = await briar.run(flowId, { text: "saved flows run anywhere" });
console.log((await run.result).outputs);
await briar.close();
```

Run it with the printed id (`node 05-run-saved.mjs flow_ba7xtPIcKjpX`):

```text
{ result: 'SAVED FLOWS RUN ANYWHERE!' }
```

You can also design a flow visually in Briarflow Studio, export its context JSON from the server, and run it inside your own Node app. Export the context with curl:

```bash
curl http://127.0.0.1:3000/api/v1/contexts/<contextId> -o portrait.json
```

Then load it with `deserializeContext` from `@briarflow/core` and save it into your store (`06-import.mjs`):

```js
import { readFile } from "node:fs/promises";
import { createBriar } from "briarflow";
import { deserializeContext } from "@briarflow/core";
import { mockPack } from "@briarflow/nodes-mock";

const briar = createBriar({ packs: [mockPack] });

// portrait.json is the context document, as GET /api/v1/contexts/:contextId returns it.
const doc = deserializeContext(await readFile("portrait.json", "utf8"));
await briar.store.save(doc);

const flowId = process.argv[2];
const run = await briar.run(flowId, {
  character: { name: "Mira", role: "sky pirate", style: "oil" },
});
const result = await run.result;
console.log(result.status, result.outputs.description);
await briar.close();
```

Run it with `node 06-import.mjs <flowId>`:

```text
succeeded Mock reply 34483bf2: Describe Mira, a sky pirate, drawn in oil style.
```

You can also drop the exported JSON straight into a `FsContextStore` directory as `<contextId>.json`. Two things to keep in mind: your app must register the same node packs that the flow uses (the Studio portrait flow uses `mock.*` nodes, so it needs `mockPack`), and media files stored by the server (such as uploaded images) do not travel inside the JSON file.

## 7. Trigger flows over HTTP

You can trigger flows from outside your process in three ways: with raw HTTP calls, with the typed client, or by embedding the Briarflow API inside your own Node server.

### Call the REST and SSE API with curl

These commands run against the bundled server (`npm run dev:server` on port `3000`). Every flow publishes a JSON Schema for its inputs and outputs, which makes it straightforward to wire a flow into webhooks or hand it to an LLM agent as a tool:

```bash
curl http://127.0.0.1:3000/api/v1/flows/<flowId>
```

The response contains `{ contextId, revision, flow, signature: { inputs, outputs } }`. Here is what `signature.inputs` looks like for the Portrait flow:

```json
{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"character":{"$ref":"#/$defs/Character"}},"required":["character"],"additionalProperties":false,"$defs":{"ArtStyle":{"type":"string","enum":["anime","pixel","oil"],"title":"ArtStyle"},"Character":{"type":"object","properties":{"name":{"type":"string"},"role":{"type":"string"},"style":{"$ref":"#/$defs/ArtStyle"}} ...
```

To run a flow and wait for the result in a single request, pass `wait=true`:

```bash
curl -X POST "http://127.0.0.1:3000/api/v1/flows/<flowId>/runs?wait=true" \
  -H 'content-type: application/json' \
  -d '{"inputs":{"character":{"name":"Mira","role":"sky pirate","style":"oil"}}}'
```

Output (abbreviated):

```json
{"runId":"run_7DKj6Ckd0u1o","flowId":"flow_RtxtCaOEpuRG","contextId":"ctx_IcDP6wUDB8vp","contextRevision":2,"status":"succeeded","startedAt":"…","finishedAt":"…","outputs":{"description":"Mock reply 34483bf2: Describe Mira, a sky pirate, drawn in oil style.","portrait":{"data":{"mediaId":"med_j4FeJq9WYVVj"},"mime":"image/svg+xml","name":"mock.svg","size":550,"width":512,"height":512}}}
```

`wait=true` waits up to `waitMs` (default `60000`, max `300000`). A failed run still returns HTTP `200` with `"status": "failed"`.

To start a run without waiting and stream live progress over SSE, omit `wait=true`:

```bash
curl -X POST http://127.0.0.1:3000/api/v1/flows/<flowId>/runs \
  -H 'content-type: application/json' \
  -d '{"inputs":{"character":{"name":"Ada","role":"engineer","style":"pixel"}}}'
```

The server responds immediately with `202`:

```json
{"runId":"run_k5u4L5wnvdmL","status":"running"}
```

Follow the event stream with `curl -N`:

```bash
curl -N http://127.0.0.1:3000/api/v1/runs/run_k5u4L5wnvdmL/events
```

First events from the stream:

```text
id: 0
event: run.started
data: {"runId":"run_k5u4L5wnvdmL","seq":0,"at":"…","type":"run.started","flowId":"flow_RtxtCaOEpuRG","contextId":"ctx_IcDP6wUDB8vp"}

id: 1
event: node.started
data: {"runId":"run_k5u4L5wnvdmL","seq":1,"at":"…","type":"node.started","nodeId":"n_in","attempt":1}
```

The stream ends with `run.completed`. You can also inspect a run with `GET /api/v1/runs/<runId>`, cancel it with `POST /api/v1/runs/<runId>/cancel`, and download raw media bytes with `GET /api/v1/media/<mediaId>`.

Invalid inputs are rejected before a run ever starts:

```bash
curl -X POST http://127.0.0.1:3000/api/v1/flows/<flowId>/runs \
  -H 'content-type: application/json' -d '{"inputs":{"character":{"name":1}}}'
```

The server answers with `422`:

```json
{"error":{"code":"run.invalid_inputs","message":"Flow \"Portrait\" received 3 invalid inputs. First: inputs.character.name must be a string (got 1)","details":{"diagnostics":[...]}}}
```

See [docs/specs/rest-api.md](docs/specs/rest-api.md) for the full endpoint reference.

### Call a server from another process with the typed client

Install `briarflow-client-0.0.0.tgz` to talk to a running server from another TypeScript or JavaScript app. The client exposes the same `run.events()` async iterator over SSE and lets you download media bytes by id. Save this as `07-client.mjs`:

```js
import { createBriarClient } from "@briarflow/client";

const client = createBriarClient({ baseUrl: "http://127.0.0.1:3000/api/v1" });

const run = await client.flows.run(process.argv[2], {
  character: { name: "Mira", role: "sky pirate", style: "oil" },
});

// Same events as a local run, streamed over SSE.
for await (const event of run.events()) {
  if (event.type === "node.completed") console.log("done", event.nodeId);
}

const result = await run.result;
console.log(result.status, result.outputs.description);

// Media outputs are references; fetch the bytes separately.
const blob = await client.media.download(result.outputs.portrait.data.mediaId);
console.log("portrait:", blob.type, blob.size, "bytes");
```

Run it with `node 07-client.mjs <flowId>`:

```text
done n_in
done n_brk
done n_tpl
done n_llm
done n_img
done n_out
succeeded Mock reply 34483bf2: Describe Mira, a sky pirate, drawn in oil style.
portrait: image/svg+xml 550 bytes
```

### Embed the HTTP API in your own Node server

Install `briarflow-server-0.0.0.tgz` and `briarflow-storage-fs-0.0.0.tgz` to mount the Briarflow REST and SSE API inside your own app. `createBriarApp(briar, options)` returns a Hono app with the full API under `/api/v1`, and `serve(app, { port })` starts it on Node and returns `{ url, port, close() }`.

Save this as `08-server.mjs`:

```js
import { createBriar } from "briarflow";
import { FsContextStore, FsMediaStore } from "@briarflow/storage-fs";
import { mockPack } from "@briarflow/nodes-mock";
import { createBriarApp, serve } from "@briarflow/server";

const briar = createBriar({
  store: new FsContextStore({ dir: "./data/contexts" }),
  blobs: new FsMediaStore({ dir: "./data/media" }),
  packs: [mockPack],
});

// The full REST + SSE API under /api/v1.
const app = createBriarApp(briar, {
  // Called for every built-in route. Return false to answer 403.
  authorize: ({ c }) => c.req.header("authorization") === `Bearer ${process.env.MY_TOKEN}`,
});

// Your own endpoint next to it: one URL, one flow, a plain JSON answer.
app.post("/api/v1/portraits", async (c) => {
  const { character } = await c.req.json();
  const run = await briar.run(process.env.PORTRAIT_FLOW, { character });
  const result = await run.result;
  return result.status === "succeeded"
    ? c.json(result.outputs)
    : c.json({ error: result.error }, 500);
});

const server = await serve(app, { port: 4000 });
console.log(`listening on ${server.url}`);
```

`authorize` runs on every **built-in** route and answers `403` when you return `false`. Custom routes you add to `app` yourself (like `/api/v1/portraits` above) are not covered by `authorize`, so check authentication inside them yourself.

The Studio dev server forwards `/api` to whatever `BRIAR_SERVER` points at, so you can aim it at your own embedded server (one without `authorize`, since the Studio sends no auth header). From the `briarflow` checkout:

```bash
BRIAR_SERVER=http://127.0.0.1:4000 npm run dev:studio
```

Make sure your server loads the same node packs that your flows use.

## Run the bundled server and Studio

If you want to work directly in the repository checkout, start the bundled API server and the Studio UI in two terminals:

```bash
# Terminal 1: REST + SSE server on http://localhost:3000
npm run dev:server

# Terminal 2: Studio on http://localhost:5173 (forwards /api to :3000)
npm run dev:studio
```

Open `http://localhost:5173`. Mock nodes are on by default, so you can build and run flows without API keys. To serve the built Studio and API from a single port (`http://localhost:3000`), build the Studio first:

```bash
npm run build -w @briarflow/studio
npm start
```

With the server running on port `3000`, you can run the end-to-end smoke script. It builds a Portrait flow over REST, runs it, follows SSE events, and downloads the generated image:

```bash
npm run smoke
```

A healthy run ends with `SMOKE OK in 81 ms` (timing varies). To keep the generated Portrait context so you can inspect it in Studio or export it with curl, pass `--keep`:

```bash
node apps/server/scripts/smoke.mjs http://127.0.0.1:3000 --keep
```

To enable real AI models in the bundled server, set `ANTHROPIC_API_KEY` before starting it for Claude. For OpenAI, add your key in the Studio under Settings > OpenAI (it is stored encrypted with AES-256-GCM in the local vault).

## Run with Docker

You can run the bundled server, built Studio, SQLite database, and media storage in one container:

```bash
docker compose up --build
```

Or build and run the image directly:

```bash
docker build -t briarflow .
docker run -p 3000:3000 -v briarflow-data:/data briarflow
```

Open `http://localhost:3000` for the Studio and `http://localhost:3000/api/v1` for the REST API. All data persists on `/data`.

## Python nodes

Briarflow can attach a Python worker as a node pack over HTTP using its standard-library-only Python SDK (Python `>= 3.10`). Create a virtual environment and install the package:

```bash
python3 -m venv python/.venv
python/.venv/bin/pip install -e 'python[test]'
```

Start the example worker and point the server at it:

```bash
python/.venv/bin/python python/examples/imaging_nodes.py
```

In another terminal:

```bash
BRIAR_PYTHON_WORKER_URL=http://127.0.0.1:8765 npm run dev:server
```

See [python/README.md](python/README.md) and [docs/guides/python-nodes.md](docs/guides/python-nodes.md) for writing your own Python nodes.

## Configuration

The bundled server (`apps/server`) reads these environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP listen port |
| `HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Bind address |
| `BRIAR_DATA_DIR` | `./data` (`/data` in Docker) | Directory for `briarflow.db`, `vault.key`, and `media/` |
| `BRIAR_VAULT_KEY` | `<BRIAR_DATA_DIR>/vault.key` | 64-char hex key for AES-256-GCM vault encryption (auto-generated if omitted) |
| `BRIAR_CORS_ORIGIN` | `http://localhost:5173,http://127.0.0.1:5173` | Comma-separated allowed origins, or `off` |
| `BRIAR_STUDIO_DIR` | `apps/studio/dist` | Path to built Studio served at `/` (`off` to run headless) |
| `BRIAR_STUDIO_CONTEXT`, `BRIAR_STUDIO_FLOW` | `(none)` | Default context/flow opened by the Studio (auto-created if missing) |
| `BRIAR_MOCK_NODES` | `true` | Enable deterministic mock nodes |
| `BRIAR_PYTHON_WORKER_URL`, `BRIAR_PYTHON_WORKER_TOKEN` | `(none)` | Attach a remote Python worker pack at startup |
| `ANTHROPIC_API_KEY` | `(none)` | Enables the `@briarflow/nodes-anthropic` pack |
| `BRIAR_LOG_LEVEL` | `info` | Log verbosity (`debug`, `info`, `warn`, `error`) |

> [!WARNING]
> **No built-in authentication:** The bundled server (`apps/server`) ships without authentication. Keep it on localhost or a private network, put an authenticating proxy in front of it, or embed `@briarflow/server` with your own `authorize` check. Do not point several server processes at one SQLite file.

## Package map

| Package | Use it for |
|---|---|
| `briarflow` | The main API: `createBriar`, contexts, flows, runs, `envSecrets` |
| `@briarflow/core` | Types, values, `defineNode`, `definePack`, `t`, `deserializeContext` |
| `@briarflow/authoring` | The command log behind every edit (used by `briarflow`) |
| `@briarflow/runtime` | The engine that runs flows (used by `briarflow`) |
| `@briarflow/nodes-std` | Standard nodes: templates, structs, lists, JSON, flow control, variables |
| `@briarflow/nodes-mock` | Fake LLM and image nodes for offline work and tests |
| `@briarflow/nodes-anthropic` | Claude nodes |
| `@briarflow/nodes-openai` | OpenAI text and image nodes |
| `@briarflow/nodes-image` | Pure-JS image steps (resize, crop, rotate, PNG/JPEG) |
| `@briarflow/storage-fs` | Contexts and media files on disk |
| `@briarflow/storage-sqlite` | Contexts, media registry, runs, vault and settings in SQLite |
| `@briarflow/server` | The REST + SSE API (`createBriarApp`, `serve`) |
| `@briarflow/client` | Typed HTTP client (`createBriarClient`) |
| `@briarflow/python` | Connects a Python worker as a node pack |
| `@briarflow/testing` | Conformance test suites for your own stores and packs |
| `@briarflow/editor`, `@briarflow/editor-react` | Editor state and the React canvas (Studio) |

`@briarflow/core`, `@briarflow/authoring`, `@briarflow/runtime`, `@briarflow/nodes-std`, `@briarflow/nodes-mock`, `@briarflow/client`, and `@briarflow/editor` use only web-standard APIs (no `node:*`), so they also run outside Node.

## Tests and contributing

From the repository root, run the full test suite and type checks:

```bash
npm test
npm run typecheck
cd python && .venv/bin/python -m pytest
```

Contributor conventions and package ownership rules live in [AGENTS.md](AGENTS.md).

## Where to go next

- **Design and status:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/STATUS.md](docs/STATUS.md), [docs/DECISIONS.md](docs/DECISIONS.md)
- **Guides:** [Writing TypeScript nodes](docs/guides/writing-nodes.md), [Writing Python nodes](docs/guides/python-nodes.md), [Writing a storage backend](docs/guides/writing-a-store.md)
- **Specs:** [Types](docs/specs/types.md), [Node API](docs/specs/node-api.md), [Execution](docs/specs/execution.md), [Runtime](docs/specs/runtime.md), [REST API](docs/specs/rest-api.md), [Media](docs/specs/media.md), [Storage](docs/specs/storage.md), [Commands](docs/specs/commands.md), [Secrets](docs/specs/secrets.md)
- **Reference server setup:** [apps/server/src/server.ts](apps/server/src/server.ts)

## License

[MIT](LICENSE)
