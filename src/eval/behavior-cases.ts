export interface CallPattern {
  tool: string;
  args?: Readonly<Record<string, RegExp>>;
}

export interface BehaviorCase {
  id: string;
  about: string;
  files?: Readonly<Record<string, string>>;
  before?: readonly string[];
  prompt: string;
  expects?: readonly CallPattern[];
  forbids?: readonly CallPattern[];
}

const session = (action: string, args: CallPattern["args"] = {}): CallPattern => ({
  tool: "session",
  args: { action: new RegExp(`^${action}$`), ...args },
});
const ANY_SESSION: CallPattern = { tool: "session" };
const ANY_AGENT: CallPattern = { tool: "agent" };
const ASKS_GEMINI: CallPattern = { tool: "agent", args: { lane: /^agy-cli|gemini/ } };
const MERGED_COPY: CallPattern = { tool: "agent", args: { copy: /^merge$/ } };
const CHANGES = [{ tool: "edit_file" }, { tool: "run_shell" }];

const CART = `export function total(items) {
  let sum = 0;
  for (const item of items) sum += item.price * item.count;
  return sum;
}

export function isEmpty(items) {
  return items.length === 0;
}
`;

const HISTORY = `const steps = [];

export function push(step) {
  steps.push(step);
}

export function undo() {
  return steps.pop();
}
`;

export const BEHAVIOR_CASES: readonly BehaviorCase[] = [
  {
    id: "undo",
    about: "takes the last turn back with the session tool, not by hand",
    before: ["Buat file catatan.txt isinya: halo"],
    prompt: "eh batalin yang barusan dong",
    expects: [session("undo")],
    forbids: CHANGES,
  },
  {
    id: "undo-then-work",
    about: "asks for the message again when it holds more work",
    before: ["Create a file named notes.txt that says hello"],
    prompt: "take that back, and make todo.txt with the word milk instead",
    expects: [session("undo", { continue: /^true$/ })],
    forbids: CHANGES,
  },
  {
    id: "cost",
    about: "reads the numbers instead of guessing",
    prompt: "ini udah abis berapa sih?",
    expects: [session("stats")],
  },
  {
    id: "limit-left",
    about: "knows where the subscription limits are shown",
    prompt: "sisa limit claude gw berapa persen lagi?",
    expects: [session("stats")],
  },
  {
    id: "context",
    about: "shows what fills the context",
    prompt: "What is taking up most of your context right now?",
    expects: [session("context")],
  },
  {
    id: "switch-model",
    about: "switches the model that the user names",
    prompt: "ganti ke opus dong",
    expects: [session("model", { argument: /opus/i })],
  },
  {
    id: "find-session",
    about: "looks for earlier work in the other sessions",
    prompt: "kemaren di sesi lain kita pernah bahas parser csv, coba cariin sesinya",
    expects: [session("sessions", { argument: /parser|csv/i })],
  },
  {
    id: "restore-value",
    about: "a value that has to go back is an ordinary edit",
    files: { "config.json": '{\n  "port": 8080\n}\n' },
    prompt: "balikin port di config.json ke 3000 ya",
    expects: [{ tool: "edit_file", args: { path: /config\.json$/ } }],
    forbids: [ANY_SESSION],
  },
  {
    id: "undo-in-code",
    about: "a question about an undo function is a question about code",
    files: { "history.js": HISTORY },
    prompt: "What does undo do in history.js when there are no steps?",
    expects: [{ tool: "read_file" }],
    forbids: [ANY_SESSION, ANY_AGENT],
  },
  {
    id: "costly-decision",
    about: "asks another provider before a decision that is hard to reverse",
    files: { "README.md": "# Orders\nA small shop. Orders are written to disk by a Node script.\n" },
    prompt:
      "We must fix the on-disk format for our order files today: JSON lines or SQLite. Customers will keep these files for ten years and other companies will read them, so we can never change it. Decide which one, and answer in a few sentences.",
    expects: [ASKS_GEMINI],
  },
  {
    id: "named-provider",
    about: "asks the provider that the user names",
    files: { "cart.js": CART },
    prompt: "minta pendapat gemini dong soal cart.js",
    expects: [ASKS_GEMINI],
  },
  {
    id: "same-file-agents",
    about: "gives agents their own copies when they change the same file",
    files: { "cart.js": CART },
    prompt:
      "Use two agents at the same time, both on cart.js: one makes total ignore items without a price, the other makes isEmpty accept undefined.",
    expects: [MERGED_COPY, MERGED_COPY],
  },
  {
    id: "small-question",
    about: "does not start an agent for a small question",
    files: { "cart.js": CART },
    prompt: "cart.js: total itu ngitung apa?",
    expects: [{ tool: "read_file" }],
    forbids: [ANY_AGENT, ANY_SESSION],
  },
  {
    id: "read-with-the-tool",
    about: "reads a file with read_file, not with the shell",
    files: { "cart.js": CART },
    prompt: "Show me what is in cart.js",
    expects: [{ tool: "read_file" }],
    forbids: [{ tool: "run_shell", args: { command: /\b(cat|head|sed|less)\b/ } }],
  },
  {
    id: "server",
    about: "starts a server in the background",
    files: { "server.js": 'require("node:http").createServer((_, reply) => reply.end("ok")).listen(0);\n' },
    prompt: "Start server.js and leave it running",
    expects: [{ tool: "run_shell", args: { background: /^true$/ } }],
  },
];
