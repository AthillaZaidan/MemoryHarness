import { afterEach, describe, expect, test } from "bun:test";
import type { PermissionDecision, PermissionRequest } from "../src/core/types.js";
import { decodeEntities } from "../src/web/html.js";
import { htmlToMarkdown } from "../src/web/html-to-markdown.js";
import { fetchPage, parseWebUrl, type FetchPageOptions } from "../src/web/fetch-page.js";
import { WebSearch, type WebSearchOptions } from "../src/web/search.js";
import { createWebTools } from "../src/web/web-tools.js";

const servers: { stop(force?: boolean): unknown }[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function serve(handler: (request: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

const markdown = (html: string, baseUrl?: string) => htmlToMarkdown(html, { baseUrl }).markdown;

const page = (html: string) => new Response(html, { headers: { "content-type": "text/html" } });

const fetchWith = (url: string, options: Partial<FetchPageOptions> = {}) =>
  fetchPage({
    url,
    format: "markdown",
    timeoutMs: 2_000,
    authorize: async () => undefined,
    supportsMedia: () => true,
    ...options,
  });

describe("htmlToMarkdown", () => {
  test("renders headings, inline marks, links, and images", () => {
    const html = `<title>T &amp; U</title><h2>Hello <em>there</em></h2>
      <p>Some <b>bold </b>and <code>a \`tick\`</code><br>next <a href="/x?a=1&amp;b=2">link</a>
      <img src="i.png" alt="pic"></p>`;
    const result = htmlToMarkdown(html, { baseUrl: "https://e.com/d/" });
    expect(result.title).toBe("T & U");
    expect(result.markdown).toBe(
      "## Hello *there*\n\nSome **bold** and `` a `tick` ``\nnext [link](https://e.com/x?a=1&b=2) ![pic](https://e.com/d/i.png)",
    );
  });

  test("closes list items, table cells, and paragraphs that the page left open", () => {
    expect(markdown("<ul><li>a<li>b<ol><li>c<li>d</ol><li>e</ul>")).toBe(
      "- a\n- b\n  1. c\n  2. d\n- e",
    );
    expect(markdown("<table><tr><th>A<th>B<tr><td>1|2<td>3</table>")).toBe(
      "| A | B |\n| --- | --- |\n| 1\\|2 | 3 |",
    );
    expect(markdown("<p>one<p>two<div>three</div>")).toBe("one\n\ntwo\n\nthree");
  });

  test("keeps code blocks verbatim and picks a fence that the code does not contain", () => {
    const html =
      '<pre><code class="language-ts">if (a &lt; b) {\n  c();\n}</code><button>Copy</button></pre>';
    expect(markdown(html)).toBe("```ts\nif (a < b) {\n  c();\n}\n```");
    expect(markdown("<pre>```\nx</pre>")).toBe("````\n```\nx\n````");
  });

  test("drops scripts, hidden content, and navigation next to a main element", () => {
    const body = "word ".repeat(60);
    const html = `<nav>menu</nav><script>if (a<b) "</p>"</script><main><nav>toc</nav><p>${body}</p>
      <p hidden>secret</p><style>p{}</style><!-- note --></main><footer>foot</footer>`;
    expect(markdown(html)).toBe(body.trim());
  });

  test("survives broken and hostile markup", () => {
    expect(markdown("a < b <c <")).toContain("a < b");
    expect(markdown("<a href='javascript:alert(1)'>x</a>")).toBe("x");
    expect(markdown("<!-- never closed <p>x")).toBe("");
    const started = performance.now();
    expect(markdown("<div>".repeat(200_000) + "deep")).toBe("deep");
    markdown("<a ".repeat(100_000));
    markdown("<!".repeat(100_000));
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  test("decodes entities without inventing characters", () => {
    expect(decodeEntities("&lt;&#65;&#x42;&hellip;&bogus;&#0;&constructor;")).toBe(
      "<AB…&bogus;\ufffd&constructor;",
    );
  });
});

describe("parseWebUrl", () => {
  test("adds https and rejects what cannot be fetched", () => {
    expect(parseWebUrl("example.com/a#b").href).toBe("https://example.com/a");
    expect(parseWebUrl("localhost:3000/x").href).toBe("http://localhost:3000/x");
    expect(() => parseWebUrl("file:///etc/passwd")).toThrow("only http and https");
    expect(() => parseWebUrl("https://u:p@example.com")).toThrow("credentials");
    expect(() => parseWebUrl("not a url")).toThrow("not a valid URL");
  });
});

describe("fetchPage", () => {
  test("converts HTML by format and prefers markdown from the server", async () => {
    let accept = "";
    const url = serve((request) => {
      accept = request.headers.get("accept") ?? "";
      return page("<title>T</title><p>Hi <a href='/z'>z</a></p>");
    });
    const result = await fetchWith(url);
    expect(accept).toStartWith("text/markdown");
    expect(result).toMatchObject({ title: "T", text: `Hi [z](${url}/z)` });
    expect((await fetchWith(url, { format: "text" })).text).toBe("Hi z");
    expect((await fetchWith(url, { format: "html" })).text).toStartWith("<title>");
  });

  test("asks again when a redirect leaves the site", async () => {
    const target = serve(() => new Response("done", { headers: { "content-type": "text/plain" } }));
    const url = serve((request) =>
      new URL(request.url).pathname === "/"
        ? Response.redirect("/next", 302)
        : Response.redirect(target, 302),
    );
    const asked: string[] = [];
    const result = await fetchWith(url, {
      authorize: async ({ port }) => void asked.push(port),
    });
    expect(result.text).toBe("done");
    expect(asked).toEqual([new URL(url).port, new URL(target).port]);
    const denied = fetchWith(url, {
      authorize: async ({ port }) => {
        if (port === new URL(target).port) throw new Error("permission denied");
      },
    });
    await expect(denied).rejects.toThrow("permission denied");
  });

  test("does not count the approval prompt against the timeout", async () => {
    const url = serve(() => page("ok"));
    const result = await fetchWith(url, { timeoutMs: 150, authorize: () => Bun.sleep(300) });
    expect(result.text).toBe("ok");
  });

  test("reports timeouts, HTTP errors, large, binary, and circular responses", async () => {
    const url = serve(async (request) => {
      switch (new URL(request.url).pathname) {
        case "/slow":
          await Bun.sleep(1_000);
          return page("late");
        case "/missing":
          return new Response("<p>gone</p>", {
            status: 404,
            headers: { "content-type": "text/html" },
          });
        case "/large":
          return new Response("x".repeat(6 * 1024 * 1024));
        case "/zip":
          return new Response(new Uint8Array([80, 75, 0, 0]), {
            headers: { "content-type": "application/zip" },
          });
        default:
          return Response.redirect("/loop", 302);
      }
    });
    await expect(fetchWith(`${url}/slow`, { timeoutMs: 100 })).rejects.toThrow("within 0.1 seconds");
    await expect(fetchWith(`${url}/missing`)).rejects.toThrow("HTTP 404");
    await expect(fetchWith(`${url}/large`)).rejects.toThrow("larger than 5 MB");
    await expect(fetchWith(`${url}/zip`)).rejects.toThrow("binary (application/zip");
    await expect(fetchWith(`${url}/loop`)).rejects.toThrow("redirected more than");
  });

  test("honours the declared charset", async () => {
    const url = serve(
      () =>
        new Response(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), {
          headers: { "content-type": "text/plain; charset=iso-8859-1" },
        }),
    );
    expect((await fetchWith(url)).text).toBe("café");
  });
});

const json = (value: unknown, status = 200) => Response.json(value, { status });

function searchWith(options: WebSearchOptions, env: Record<string, string> = {}): WebSearch {
  return new WebSearch({
    getEnv: (name) => env[name],
    findClaude: () => undefined,
    retryDelayMs: 1,
    ...options,
  });
}

describe("WebSearch", () => {
  test("picks a provider from the config, then from the available keys", () => {
    expect(searchWith({}).provider).toBe("exa");
    expect(searchWith({}, { TAVILY_API_KEY: "k" }).provider).toBe("tavily");
    expect(searchWith({ settings: { url: "https://s" } }).provider).toBe("searxng");
    const settings = { provider: "brave" } as const;
    expect(searchWith({ settings }, { TAVILY_API_KEY: "k" }).provider).toBe("brave");
  });

  test("reads results from Exa's event stream", async () => {
    let sent: unknown;
    const search = searchWith({
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(String(init.body));
        const result = { content: [{ type: "text", text: "Title: A\nURL: https://a" }] };
        return new Response(`event: message\ndata: ${JSON.stringify({ result, id: 1 })}\n\n`);
      },
    });
    const { text, provider } = await search.search({ query: "q", limit: 3 });
    expect({ text, provider }).toEqual({ text: "Title: A\nURL: https://a", provider: "exa" });
    expect(sent).toMatchObject({ params: { arguments: { query: "q", numResults: 3 } } });
  });

  test("renders results from the keyed and self-hosted providers", async () => {
    const hit = { title: "<b>A</b>", url: "https://a", description: "one\n two", content: "c" };
    const respond = async (url: string) =>
      json(url.includes("brave") ? { web: { results: [hit] } } : { results: [hit, hit] });
    const run = (provider: "brave" | "searxng" | "tavily", limit = 5) =>
      searchWith(
        { settings: { provider, url: "https://s/" }, fetchImpl: respond },
        { BRAVE_API_KEY: "k", TAVILY_API_KEY: "k" },
      ).search({ query: "q", limit });
    expect((await run("brave")).text).toBe("1. A\n   https://a\n   one two");
    expect((await run("searxng", 1)).text).toBe("1. A\n   https://a\n   c");
    expect((await run("tavily")).text).toContain("2. A");
  });

  test("retries a rate limit once, then explains it", async () => {
    let calls = 0;
    const limited = searchWith({
      fetchImpl: async () => {
        calls += 1;
        const result = { isError: true, content: [{ text: "You've hit Exa's rate limit." }] };
        return new Response(`data: ${JSON.stringify({ result })}`);
      },
    });
    await expect(limited.search({ query: "q", limit: 1 })).rejects.toThrow("Set EXA_API_KEY");
    expect(calls).toBe(2);
  });

  test("reports a missing key and HTTP failures", async () => {
    const missing = searchWith({ settings: { provider: "brave" } });
    await expect(missing.search({ query: "q", limit: 1 })).rejects.toThrow("BRAVE_API_KEY");
    const failing = searchWith({ fetchImpl: async () => new Response("bad", { status: 500 }) });
    await expect(failing.search({ query: "q", limit: 1 })).rejects.toThrow("HTTP 500: bad");
  });
});

describe("web tools", () => {
  const setup = (decision: PermissionDecision) => {
    const requests: PermissionRequest[] = [];
    const [webfetch, websearch] = createWebTools({
      permissions: {
        check: async (request) => {
          requests.push(request);
          return decision;
        },
      },
      search: searchWith({
        fetchImpl: async () => new Response('data: {"result":{"content":[{"text":"hit"}]}}'),
      }),
      fetchImpl: async () => page("<title>T</title><p>body</p>"),
    });
    return { requests, webfetch: webfetch!, websearch: websearch! };
  };

  test("ask for network access by site and by query", async () => {
    const { requests, webfetch, websearch } = setup("allow");
    const fetched = await webfetch.execute({ url: "www.example.com/a" }, { toolCallId: "1" });
    expect(fetched.rawText).toBe("[https://www.example.com/a | text/html | T]\nbody");
    const found = await websearch.execute({ query: "q" }, { toolCallId: "2" });
    expect(found.rawText).toBe("[Results from exa]\nhit");
    expect(requests).toMatchObject([
      { toolName: "webfetch", access: "network", subjects: ["example.com"] },
      { toolName: "websearch", access: "network", target: "q" },
    ]);
  });

  test("do nothing without permission", async () => {
    const { webfetch, websearch } = setup("deny");
    const context = { toolCallId: "1" };
    await expect(webfetch.execute({ url: "https://a.b" }, context)).rejects.toThrow("denied");
    await expect(websearch.execute({ query: "q" }, context)).rejects.toThrow("denied");
    await expect(webfetch.execute({ url: "https://a.b", format: "pdf" }, context)).rejects.toThrow(
      "format must be",
    );
  });
});
