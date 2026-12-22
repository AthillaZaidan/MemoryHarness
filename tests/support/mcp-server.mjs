import { createInterface } from "node:readline";

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const text = (value) => ({ content: [{ type: "text", text: value }] });
const schema = (properties = {}) => ({ type: "object", properties });

let tools = [
  { name: "echo", description: "Repeat text", inputSchema: schema({ text: { type: "string" } }) },
  { name: "env", description: "Read a variable", inputSchema: schema({ name: { type: "string" } }) },
  { name: "pixel", description: "Return an image", inputSchema: schema() },
  { name: "fail", description: "Fail", inputSchema: schema() },
  { name: "slow", description: "Never answer", inputSchema: schema() },
  { name: "crash", description: "Exit", inputSchema: schema() },
  { name: "grow", description: "Add a tool", inputSchema: schema() },
  { name: "roots", description: "Ask for the roots", inputSchema: schema() },
];
const waiting = new Map();
const cancelled = [];

const calls = {
  echo: ({ text: value }) => text(`echo: ${value}`),
  env: ({ name }) => text(String(process.env[name])),
  pixel: () => ({ content: [{ type: "image", mimeType: "image/png", data: PIXEL }] }),
  fail: () => ({ ...text("it broke"), isError: true }),
  crash: () => process.exit(7),
  grow: () => {
    tools = [...tools, { name: "grown", description: "New", inputSchema: schema() }];
    send({ method: "notifications/tools/list_changed" });
    return text(`cancelled: ${cancelled.length}`);
  },
};

const methods = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion,
    capabilities: { tools: { listChanged: true }, prompts: {}, resources: {} },
    serverInfo: { name: "fixture", version: "1" },
    instructions: "Call echo before anything else.",
  }),
  "tools/list": ({ cursor }) =>
    cursor ? { tools: tools.slice(3) } : { tools: tools.slice(0, 3), nextCursor: "2" },
  "prompts/list": () => ({
    prompts: [
      {
        name: "review",
        description: "Review a file",
        arguments: [{ name: "file", required: true }, { name: "focus" }],
      },
    ],
  }),
  "prompts/get": ({ arguments: { file, focus } }) => ({
    messages: [{ role: "user", content: { type: "text", text: `Review ${file} for ${focus}` } }],
  }),
  "resources/list": () => ({ resources: [{ uri: "note://1", name: "note", description: "A note" }] }),
  "resources/read": ({ uri }) => ({ contents: [{ uri, text: "note body" }] }),
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params = {}, result } = JSON.parse(line);
  if (method === undefined) {
    waiting.get(id)?.(result);
    return;
  }
  if (method === "notifications/cancelled") cancelled.push(params.requestId);
  if (id === undefined) return;
  if (method === "tools/call") {
    if (params.name === "slow") return;
    if (params.name === "roots") {
      waiting.set("r1", ({ roots }) => send({ id, result: text(roots[0].uri) }));
      send({ id: "r1", method: "roots/list" });
      return;
    }
    send({ id, result: calls[params.name](params.arguments) });
    return;
  }
  const handler = methods[method];
  if (handler) send({ id, result: handler(params) });
  else send({ id, error: { code: -32601, message: `no ${method}` } });
});
