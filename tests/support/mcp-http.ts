import { createHash } from "node:crypto";

export type HttpStyle = "json" | "sse" | "modern" | "old";

export interface FakeMcpOptions {
  style?: HttpStyle;
  requiresAuth?: boolean;
  canRegister?: boolean;
  announcesIssuer?: boolean;
}

interface RpcMessage {
  id?: number;
  method?: string;
  params?: Record<string, any>;
}

export interface SeenRequest {
  method: string;
  path: string;
  headers: Headers;
  rpc?: RpcMessage;
}

const TOOLS = [
  {
    name: "add",
    description: "Add two numbers",
    inputSchema: {
      type: "object",
      properties: {
        a: { type: "number", "x-mcp-header": "First" },
        b: { type: "number" },
      },
    },
  },
];

export class FakeMcpServer {
  readonly seen: SeenRequest[] = [];
  readonly grants: Record<string, string>[] = [];
  readonly server: ReturnType<typeof Bun.serve>;
  sessions = new Set<string>();
  accepted = new Set<string>();
  missingScope: string | undefined;
  scopesAsked: (string | null)[] = [];
  private readonly options: FakeMcpOptions;
  private readonly codes = new Map<string, { challenge: string; redirect: string }>();
  private issued = 0;
  private stream: ReadableStreamDefaultController<string> | undefined;

  constructor(options: FakeMcpOptions = {}) {
    this.options = options;
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => this.route(request) });
  }

  get origin(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  get url(): string {
    return `${this.origin}/mcp`;
  }

  rpcMethods(): string[] {
    return this.seen.flatMap(({ rpc }) => rpc?.method ?? []);
  }

  stop(): void {
    void this.server.stop(true);
  }

  private async route(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const isMcp = pathname === "/mcp" || pathname === "/messages";
    const body = request.method === "POST" ? await request.text() : "";
    const rpc = isMcp && body ? (JSON.parse(body) as RpcMessage) : undefined;
    this.seen.push({ method: request.method, path: pathname, headers: request.headers, rpc });
    if (isMcp) return this.answerMcp(request, rpc);
    switch (pathname) {
      case "/.well-known/oauth-protected-resource/mcp":
        return Response.json({
          resource: this.url,
          authorization_servers: [`${this.origin}/as`],
          scopes_supported: ["read"],
        });
      case "/.well-known/oauth-authorization-server/as":
        return Response.json({
          issuer: `${this.origin}/as`,
          authorization_endpoint: `${this.origin}/authorize`,
          token_endpoint: `${this.origin}/token`,
          ...(this.options.canRegister === false
            ? {}
            : { registration_endpoint: `${this.origin}/register` }),
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: this.options.announcesIssuer ?? false,
        });
      case "/register":
        return Response.json({ client_id: "client-1" }, { status: 201 });
      case "/authorize": {
        const code = `code-${(this.issued += 1)}`;
        const redirect = searchParams.get("redirect_uri")!;
        this.scopesAsked.push(searchParams.get("scope"));
        this.codes.set(code, { challenge: searchParams.get("code_challenge")!, redirect });
        const target = new URL(redirect);
        target.searchParams.set("code", code);
        target.searchParams.set("state", searchParams.get("state")!);
        if (this.options.announcesIssuer) target.searchParams.set("iss", `${this.origin}/as`);
        return Response.redirect(target.href, 302);
      }
      case "/token":
        return this.answerToken(Object.fromEntries(new URLSearchParams(body)));
      default:
        return new Response("not found", { status: 404 });
    }
  }

  private answerToken(form: Record<string, string>): Response {
    this.grants.push(form);
    if (form["grant_type"] === "authorization_code") {
      const code = this.codes.get(form["code"]!);
      const proof = createHash("sha256").update(form["code_verifier"]!).digest("base64url");
      if (!code || code.challenge !== proof || code.redirect !== form["redirect_uri"]) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
    } else if (form["refresh_token"] !== `refresh-${this.issued}`) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    this.issued += 1;
    const token = `token-${this.issued}`;
    this.accepted = new Set([token]);
    return Response.json({
      access_token: token,
      refresh_token: `refresh-${this.issued}`,
      expires_in: 3_600,
    });
  }

  private answerMcp(request: Request, rpc: RpcMessage | undefined): Response {
    const token = request.headers.get("authorization")?.replace("Bearer ", "");
    if (this.options.requiresAuth && !this.accepted.has(token ?? "")) {
      return new Response("", { status: 401, headers: { "www-authenticate": "Bearer" } });
    }
    if (this.missingScope && rpc?.method === "tools/call") {
      const challenge = `Bearer error="insufficient_scope", scope="${this.missingScope}"`;
      return new Response("", { status: 403, headers: { "www-authenticate": challenge } });
    }
    if (this.options.style === "old") return this.answerOld(request, rpc);
    if (request.method === "GET") return new Response("", { status: 405 });
    if (request.method === "DELETE") {
      this.sessions.delete(request.headers.get("mcp-session-id") ?? "");
      return new Response(null, { status: 204 });
    }
    if (this.options.style === "modern") return this.answerModern(rpc!);
    const session = request.headers.get("mcp-session-id");
    if (rpc!.method === "initialize") {
      const id = `session-${this.sessions.size + this.seen.length}`;
      this.sessions.add(id);
      return this.reply(rpc!, { "mcp-session-id": id });
    }
    if (!session || !this.sessions.has(session)) return new Response("gone", { status: 404 });
    return rpc!.id === undefined ? new Response(null, { status: 202 }) : this.reply(rpc!);
  }

  private answerModern(rpc: RpcMessage): Response {
    if (rpc.method === "initialize") {
      const error = { code: -32_601, message: "unknown method initialize" };
      return Response.json({ jsonrpc: "2.0", id: rpc.id, error }, { status: 404 });
    }
    return this.reply(rpc);
  }

  private answerOld(request: Request, rpc: RpcMessage | undefined): Response {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp" && request.method === "POST") return new Response("", { status: 405 });
    if (request.method === "GET") {
      const body = new ReadableStream<string>({
        start: (controller) => {
          this.stream = controller;
          controller.enqueue("event: endpoint\ndata: /messages?session=1\n\n");
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (rpc?.id !== undefined) {
      this.stream!.enqueue(`event: message\ndata: ${JSON.stringify(this.payload(rpc))}\n\n`);
    }
    return new Response("accepted", { status: 202 });
  }

  private reply(rpc: RpcMessage, headers: Record<string, string> = {}): Response {
    const payload = this.payload(rpc);
    if (this.options.style !== "sse") return Response.json(payload, { headers });
    const note = { jsonrpc: "2.0", method: "notifications/message", params: { data: "working" } };
    const text = [note, payload].map((item) => `event: message\ndata: ${JSON.stringify(item)}\n\n`);
    return new Response(text.join(""), {
      headers: { ...headers, "content-type": "text/event-stream" },
    });
  }

  private payload({ id, method, params }: RpcMessage): Record<string, unknown> {
    const capabilities = { tools: {} };
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: params?.["protocolVersion"],
        capabilities,
        serverInfo: { name: "remote" },
      },
      "server/discover": { supportedVersions: ["2026-07-28"], capabilities },
      "tools/list": { tools: TOOLS },
      "tools/call": {
        content: [{ type: "text", text: `sum: ${params?.["arguments"]?.a + params?.["arguments"]?.b}` }],
      },
    };
    return { jsonrpc: "2.0", id, result: results[method!] };
  }
}
