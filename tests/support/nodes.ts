import type { ContextNode, ToolDefinition } from "../../src/core/types.js";

export const SAMPLE_TOOLS: ToolDefinition[] = [
  { name: "read_file", description: "read", inputSchema: { type: "object", properties: {} } },
  { name: "branch", description: "branch", inputSchema: { type: "object", properties: {} } },
];

export function makeNode(
  nodeId: string,
  irView: Partial<ContextNode["irView"]> & Pick<ContextNode["irView"], "role">,
  rawProviderBlocks: unknown[] = [],
): ContextNode {
  return {
    nodeId,
    parentId: null,
    laneId: "lane",
    epoch: 1,
    role: irView.role,
    irView: { text: "", ...irView },
    rawProviderBlocks,
    provider: "test",
    modelId: "test",
    toolCallIds: [],
  };
}

export function requestParams(nodes: ContextNode[], modelId: string, forkNodeId?: string) {
  return {
    requestId: "req_1",
    laneId: "lane",
    modelId,
    effort: "high",
    systemPrompt: "system prompt",
    tools: SAMPLE_TOOLS,
    nodes,
    forkNodeId,
  };
}

export function stubFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  return { calls, fetchImpl };
}

export async function withEnv(
  values: Record<string, string | undefined>,
  action: () => Promise<void>,
): Promise<void> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const apply = (entries: Record<string, string | undefined>): void => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(values);
  try {
    await action();
  } finally {
    apply(previous);
  }
}

export function stubStream(events: readonly unknown[], chunkBytes = 7) {
  const calls: { url: string; init: RequestInit }[] = [];
  const text = events
    .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\r\n\r\n`)
    .join("");
  const bytes = new TextEncoder().encode(`: comment\r\n\r\n${text}`);
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += chunkBytes) {
          controller.enqueue(bytes.slice(at, at + chunkBytes));
        }
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
  };
  return { calls, fetchImpl };
}
