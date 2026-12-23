import { describe, expect, test } from "bun:test";
import { detectTermCaps, type TermCaps } from "../src/cli/ui/caps.js";
import { renderDisplayMath, renderInlineMath } from "../src/cli/ui/latex.js";
import { renderMarkdown, StreamingMarkdownRenderer } from "../src/cli/ui/markdown.js";
import { displayWidth, stripAnsi } from "../src/cli/ui/width.js";

const tex = String.raw;
const UTF8 = { LANG: "en_US.UTF-8", TERM: "xterm-256color" };
const caps: TermCaps = detectTermCaps({ stream: { isTTY: true, columns: 80 }, env: UTF8 });
const show = (text: string, target = caps): string => stripAnsi(renderMarkdown(text, { caps: target }));
const display = (source: string, width = 100): string => renderDisplayMath(source, width)!.join("\n");

describe("inline formulas", () => {
  test.each([
    [tex`x_1^2 + y_{ij}`, "x₁² + yᵢⱼ"],
    [tex`e^{i\pi} + 1 = 0`, "e^(iπ) + 1 = 0"],
    [tex`\int_0^\infty e^{-x^2}\,dx`, "∫₀^∞ e^(−x²) dx"],
    [tex`\frac{a+b}{2c}`, "(a + b)/(2c)"],
    [tex`\frac{\partial f}{\partial x}`, "∂f/∂x"],
    [tex`\frac{P(B \mid A) P(A)}{P(B)}`, "P(B ∣ A)P(A)/P(B)"],
    [tex`\sqrt{b^2 - 4ac} + \sqrt[3]{x}`, "√(b² − 4ac) + ³√x"],
    [tex`O(n \log n) \leq \Theta(n^2)`, "O(n log n) ≤ Θ(n²)"],
    [tex`\sum_{i=1}^{n} i`, "∑ᵢ₌₁ⁿ i"],
    [tex`-x \cdot (-y)`, "−x · (−y)"],
    [tex`\mathbb{R}^n, \mathcal{L}, \mathbf{x}`, "ℝⁿ, ℒ, 𝐱"],
    [tex`\hat{\beta}_{\text{OLS}} \in \mathbb{R}`, "β̂_(OLS) ∈ ℝ"],
    [tex`f'(x) \not= 3.14`, "f′(x) ≠ 3.14"],
    [tex`\text{if } x > 0`, "if x > 0"],
    [tex`\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}`, "(1 2; 3 4)"],
    [tex`\mathrm{softmax}(z)_i`, "softmax(z)ᵢ"],
    [tex`100\% \{a\}`, "100%{a}"],
  ])("%s", (source, expected) => {
    expect(renderInlineMath(source)).toBe(expected);
  });

  test.each([tex`\foo{x}`, "{a", "a}", tex`\frac{a}`, tex`\left( a`, "x^1^2", tex`\begin{x}a\end{x}`, "{".repeat(200)])(
    "gives up on %s",
    (source) => {
      expect(renderInlineMath(source)).toBeUndefined();
      expect(renderDisplayMath(source, 80)).toBeUndefined();
    },
  );
});

describe("display formulas", () => {
  test("stacks fractions and roots", () => {
    expect(display(tex`x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}`)).toBe(
      [
        "            ________",
        "     −b ± ╲╱b² − 4ac",
        "x = ─────────────────",
        "           2a",
      ].join("\n"),
    );
  });

  test("puts limits over and under", () => {
    expect(display(tex`\sum_{i=1}^{n} i = \lim_{x \to 0} x`)).toBe(
      [" n", " ∑  i = lim x", "i=1     x→0"].join("\n"),
    );
  });

  test("draws tall brackets, matrices, and cases", () => {
    expect(display(tex`\begin{pmatrix} 1 & 2 \\ 3 & 40 \end{pmatrix}`)).toBe("⎛ 1  2  ⎞\n⎝ 3  40 ⎠");
    expect(display(tex`f = \begin{cases} 1 & a \\ 0 & b \end{cases}`)).toBe("f = ⎧ 1  a\n    ⎩ 0  b");
    expect(display(tex`\left[ \frac{a}{b} \right]`)).toBe("⎡ a ⎤\n⎢───⎥\n⎣ b ⎦");
  });

  test("lines up equations", () => {
    expect(display(tex`\begin{align*} a &= b + c \\ &= dd \end{align*}`)).toBe("a = b + c\n  = dd");
    expect(display(tex`a &= b \\ cc &= d`)).toBe(" a = b\ncc = d");
  });

  test("falls back to one line per row when the terminal is narrow", () => {
    const source = tex`\begin{aligned} a &= \frac{b + c + d + e}{f} \\ &= g \end{aligned}`;
    expect(display(source, 12)).toBe("a = (b + c + d + e)/f\n= g");
  });
});

const DOCUMENT = [
  tex`# Euler $e^{i\pi}$`,
  tex`Roots $x_1$ and \(x_2\). It costs $5 and $10, or US$7-$9, set $HOME and $PATH/$A.`,
  "$$",
  tex`\frac{a}{b}`,
  "$$",
  tex`Then $$\sum_{i=1}^n i$$, and more.`,
  tex`- item **bold $\alpha$** \[ \frac{a}{b} \]`,
  "  after",
  tex`> quote $\beta$ \$5 C:\dir \*`,
  tex`| $\alpha^2$ | ${"`$x$`"} | $a|b$ |`,
  tex`Broken $\foo{x}$ and $$ open`,
  "",
  "$$ a",
  "",
  "b $$",
  "next $a `b`$ end",
  "```",
  "$x^2$",
  "```",
  "$x$",
].join("\n");

describe("formulas in Markdown", () => {
  test("splitting the text anywhere gives the same output", () => {
    const whole = renderMarkdown(DOCUMENT, { caps });
    const renderer = new StreamingMarkdownRenderer({ caps });
    for (let index = 0; index <= DOCUMENT.length; index += 1) {
      const first = renderer.push(DOCUMENT.slice(0, index));
      expect(first + renderer.push(DOCUMENT.slice(index)) + renderer.end()).toBe(whole);
    }
  });

  test("renders formulas and leaves money, variables, and code alone", () => {
    const lines = show(DOCUMENT).split("\n");
    expect(lines[0]).toBe("Euler e^(iπ)");
    expect(show(DOCUMENT).replace(/\s+/g, " ")).toContain(
      "Roots x₁ and x₂. It costs $5 and $10, or US$7-$9, set $HOME and $PATH/$A.",
    );
    expect(lines).toContain("   a");
    expect(lines).toContain("  ───");
    expect(lines).toContain("and more.");
    expect(lines).toContain(tex`Broken $\foo{x}$ and $$ open`);
    expect(lines).toContain("next $a b$ end");
    expect(lines).toContain("$x^2$");
    expect(lines.at(-1)).toBe("x");
  });

  test("loses nothing when an open formula ends in a half-read line", () => {
    for (const tail of ["-", "```", "| a", "1.", "$x", "`y"]) {
      expect(show(`$$\n${tail}`)).toBe(`$$\n${tail}`);
    }
  });

  test("keeps table columns lined up", () => {
    const row = tex`| $\alpha^2$ | b |`;
    const shown = show(row);
    expect(shown).toBe("| α²         | b |");
    expect(displayWidth(shown)).toBe(displayWidth(row));
  });

  test("keeps the source in a pipe and without Unicode", () => {
    const text = tex`$\alpha$ and $$\frac{a}{b}$$`;
    expect(show(text, detectTermCaps({ stream: {}, env: UTF8 }))).toBe(text);
    const ascii = detectTermCaps({ stream: { isTTY: true, columns: 80 }, env: { LANG: "C", TERM: "xterm" } });
    expect(show(text, ascii)).toBe(text);
  });

  test("stays fast on a long unclosed formula", () => {
    const startedAt = performance.now();
    show(`$$ ${"a \\$ ".repeat(20_000)}`);
    show(`$$ ${"$ ".repeat(5_000)}`);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });
});
