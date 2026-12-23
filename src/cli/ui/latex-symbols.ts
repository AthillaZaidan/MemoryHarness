export type AtomKind =
  | "ord"
  | "bin"
  | "rel"
  | "open"
  | "close"
  | "punct"
  | "function"
  | "big"
  | "integral";

function pairs(list: string): [string, string][] {
  return list
    .trim()
    .split(/\s*\n\s*|\s{2,}/)
    .map((entry) => entry.split(" ") as [string, string]);
}

const ORDINARY = `
  alpha α  beta β  gamma γ  delta δ  epsilon ϵ  varepsilon ε  zeta ζ  eta η  theta θ  vartheta ϑ
  iota ι  kappa κ  lambda λ  mu μ  nu ν  xi ξ  omicron ο  pi π  varpi ϖ  rho ρ  varrho ϱ  sigma σ
  varsigma ς  tau τ  upsilon υ  phi ϕ  varphi φ  chi χ  psi ψ  omega ω  Gamma Γ  Delta Δ  Theta Θ
  Lambda Λ  Xi Ξ  Pi Π  Sigma Σ  Upsilon Υ  Phi Φ  Psi Ψ  Omega Ω  infty ∞  partial ∂  nabla ∇
  hbar ℏ  ell ℓ  Re ℜ  Im ℑ  aleph ℵ  beth ℶ  wp ℘  emptyset ∅  varnothing ∅  forall ∀  exists ∃
  nexists ∄  neg ¬  lnot ¬  top ⊤  bot ⊥  angle ∠  triangle △  square □  Box □  blacksquare ■
  qed ∎  degree °  prime ′  imath ı  jmath ȷ  ldots …  dots …  dotsc …  dotsb ⋯  cdots ⋯  vdots ⋮
  ddots ⋱  checkmark ✓  dagger †  ddagger ‡  star ⋆  S §  P ¶  copyright ©  pounds £  euro €
  flat ♭  sharp ♯  natural ♮  clubsuit ♣  diamondsuit ♢  heartsuit ♡  spadesuit ♠  backslash \\
  complement ∁  eth ð  mho ℧  R ℝ  N ℕ  Z ℤ  Q ℚ  C ℂ
`;

const BINARY = `
  times ×  div ÷  pm ±  mp ∓  cdot ·  ast ∗  circ ∘  bullet ∙  oplus ⊕  ominus ⊖  otimes ⊗
  oslash ⊘  odot ⊙  cup ∪  cap ∩  sqcup ⊔  sqcap ⊓  uplus ⊎  setminus ∖  smallsetminus ∖  wedge ∧
  land ∧  vee ∨  lor ∨  wr ≀  diamond ⋄  bmod mod  rtimes ⋊  ltimes ⋉  bowtie ⋈  amalg ⨿
`;

const RELATIONS = `
  leq ≤  le ≤  geq ≥  ge ≥  leqslant ⩽  geqslant ⩾  neq ≠  ne ≠  ll ≪  gg ≫  equiv ≡  approx ≈
  sim ∼  simeq ≃  cong ≅  propto ∝  doteq ≐  triangleq ≜  coloneqq ≔  prec ≺  succ ≻  preceq ⪯
  succeq ⪰  in ∈  notin ∉  ni ∋  subset ⊂  supset ⊃  subseteq ⊆  supseteq ⊇  subsetneq ⊊
  supsetneq ⊋  sqsubseteq ⊑  sqsupseteq ⊒  mid ∣  nmid ∤  parallel ∥  perp ⊥  models ⊨  vdash ⊢
  dashv ⊣  Vdash ⊩  vDash ⊨  asymp ≍  lesssim ≲  gtrsim ≳  to →  rightarrow →  longrightarrow ⟶
  leftarrow ←  gets ←  longleftarrow ⟵  leftrightarrow ↔  Rightarrow ⇒  Longrightarrow ⟹
  implies ⟹  Leftarrow ⇐  impliedby ⟸  Leftrightarrow ⇔  Longleftrightarrow ⟺  iff ⟺  mapsto ↦
  longmapsto ⟼  uparrow ↑  downarrow ↓  updownarrow ↕  Uparrow ⇑  Downarrow ⇓  nearrow ↗
  searrow ↘  swarrow ↙  nwarrow ↖  hookrightarrow ↪  hookleftarrow ↩  rightharpoonup ⇀
  leftharpoonup ↼  rightleftharpoons ⇌  leadsto ⇝  rightsquigarrow ⇝  therefore ∴  because ∵
`;

const OPENERS = `langle ⟨  lceil ⌈  lfloor ⌊  lbrace {  lbrack [  lvert |  lVert ‖  { {`;
const CLOSERS = `rangle ⟩  rceil ⌉  rfloor ⌋  rbrace }  rbrack ]  rvert |  rVert ‖  } }`;
const BIG = `
  sum ∑  prod ∏  coprod ∐  bigcup ⋃  bigcap ⋂  bigvee ⋁  bigwedge ⋀  bigoplus ⨁  bigotimes ⨂
  bigodot ⨀  biguplus ⨄  bigsqcup ⨆
`;
const INTEGRALS = `int ∫  iint ∬  iiint ∭  oint ∮  oiint ∯`;
const PLAIN_FUNCTIONS =
  "sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln lg exp deg dim ker hom arg";
const LIMIT_FUNCTIONS = "lim limsup liminf max min sup inf det gcd Pr argmax argmin injlim projlim";

function classify(list: string, kind: AtomKind): [string, { text: string; kind: AtomKind }][] {
  return pairs(list).map(([name, text]) => [name, { text, kind }]);
}

export const SYMBOLS: ReadonlyMap<string, { text: string; kind: AtomKind }> = new Map([
  ...classify(ORDINARY, "ord"),
  ...classify(BINARY, "bin"),
  ...classify(RELATIONS, "rel"),
  ...classify(OPENERS, "open"),
  ...classify(CLOSERS, "close"),
  ...classify(BIG, "big"),
  ...classify(INTEGRALS, "integral"),
  ["|", { text: "‖", kind: "ord" }],
  ["Vert", { text: "‖", kind: "ord" }],
  ["vert", { text: "|", kind: "ord" }],
  ["%", { text: "%", kind: "ord" }],
  ["$", { text: "$", kind: "ord" }],
  ["#", { text: "#", kind: "ord" }],
  ["&", { text: "&", kind: "ord" }],
  ["_", { text: "_", kind: "ord" }],
]);

type FunctionEntry = [string, { text: string; hasLimits: boolean }];

export const FUNCTIONS: ReadonlyMap<string, { text: string; hasLimits: boolean }> = new Map([
  ...PLAIN_FUNCTIONS.split(" ").map((name): FunctionEntry => [name, { text: name, hasLimits: false }]),
  ...LIMIT_FUNCTIONS.split(" ").map((name): FunctionEntry => {
    const text = /^(?:lim|arg|inj|proj)(?=sup|inf|max|min|lim)/.test(name)
      ? name.replace(/^(lim|arg|inj|proj)/, "$1 ")
      : name;
    return [name, { text, hasLimits: true }];
  }),
]);

export const ACCENTS: Readonly<Record<string, string>> = {
  hat: "\u0302",
  widehat: "\u0302",
  bar: "\u0304",
  vec: "\u20d7",
  tilde: "\u0303",
  widetilde: "\u0303",
  dot: "\u0307",
  ddot: "\u0308",
  check: "\u030c",
  breve: "\u0306",
  acute: "\u0301",
  grave: "\u0300",
  mathring: "\u030a",
};

export const SPACES: Readonly<Record<string, string>> = {
  ",": " ",
  ":": " ",
  ";": " ",
  " ": " ",
  "!": "",
  quad: "  ",
  qquad: "    ",
  thinspace: " ",
  enspace: " ",
  hfill: "  ",
};

export const IGNORED_COMMANDS: ReadonlySet<string> = new Set([
  "displaystyle",
  "textstyle",
  "scriptstyle",
  "limits",
  "nolimits",
  "nonumber",
  "notag",
  "middle",
  "big",
  "Big",
  "bigg",
  "Bigg",
  "bigl",
  "bigr",
  "Bigl",
  "Bigr",
  "biggl",
  "biggr",
  "Biggl",
  "Biggr",
  "centering",
  "allowbreak",
]);

const SUPERSCRIPTS = new Map(
  pairs(`
    0 ⁰  1 ¹  2 ²  3 ³  4 ⁴  5 ⁵  6 ⁶  7 ⁷  8 ⁸  9 ⁹  + ⁺  − ⁻  = ⁼  ( ⁽  ) ⁾
    a ᵃ  b ᵇ  c ᶜ  d ᵈ  e ᵉ  f ᶠ  g ᵍ  h ʰ  i ⁱ  j ʲ  k ᵏ  l ˡ  m ᵐ  n ⁿ  o ᵒ  p ᵖ  r ʳ  s ˢ
    t ᵗ  u ᵘ  v ᵛ  w ʷ  x ˣ  y ʸ  z ᶻ  A ᴬ  B ᴮ  D ᴰ  E ᴱ  G ᴳ  H ᴴ  I ᴵ  J ᴶ  K ᴷ  L ᴸ  M ᴹ
    N ᴺ  O ᴼ  P ᴾ  R ᴿ  T ᵀ  U ᵁ  V ⱽ  W ᵂ  β ᵝ  γ ᵞ  δ ᵟ  φ ᵠ  χ ᵡ  θ ᶿ  ′ ′  ∘ °  ⊤ ᵀ
    * *  ∗ *  † †
  `),
);

const SUBSCRIPTS = new Map(
  pairs(`
    0 ₀  1 ₁  2 ₂  3 ₃  4 ₄  5 ₅  6 ₆  7 ₇  8 ₈  9 ₉  + ₊  − ₋  = ₌  ( ₍  ) ₎
    a ₐ  e ₑ  h ₕ  i ᵢ  j ⱼ  k ₖ  l ₗ  m ₘ  n ₙ  o ₒ  p ₚ  r ᵣ  s ₛ  t ₜ  u ᵤ  v ᵥ  x ₓ
    β ᵦ  γ ᵧ  ρ ᵨ  φ ᵩ  χ ᵪ
  `),
);

export function toScript(text: string, position: "sup" | "sub"): string | undefined {
  const table = position === "sup" ? SUPERSCRIPTS : SUBSCRIPTS;
  let result = "";
  for (const character of text) {
    const mapped = table.get(character);
    if (mapped === undefined) return undefined;
    result += mapped;
  }
  return result || undefined;
}

interface Alphabet {
  upper: number;
  lower?: number;
  digit?: number;
  exceptions?: Readonly<Record<string, string>>;
}

const DOUBLE_STRUCK: Alphabet = {
  upper: 0x1d538,
  lower: 0x1d552,
  digit: 0x1d7d8,
  exceptions: { C: "ℂ", H: "ℍ", N: "ℕ", P: "ℙ", Q: "ℚ", R: "ℝ", Z: "ℤ" },
};
const SCRIPT: Alphabet = {
  upper: 0x1d49c,
  exceptions: { B: "ℬ", E: "ℰ", F: "ℱ", H: "ℋ", I: "ℐ", L: "ℒ", M: "ℳ", R: "ℛ" },
};
const FRAKTUR: Alphabet = {
  upper: 0x1d504,
  lower: 0x1d51e,
  exceptions: { C: "ℭ", H: "ℌ", I: "ℑ", R: "ℜ", Z: "ℨ" },
};
const BOLD: Alphabet = { upper: 0x1d400, lower: 0x1d41a, digit: 0x1d7ce };

const ALPHABETS: Readonly<Record<string, Alphabet>> = {
  mathbb: DOUBLE_STRUCK,
  mathcal: SCRIPT,
  mathscr: SCRIPT,
  mathfrak: FRAKTUR,
  mathbf: BOLD,
  boldsymbol: BOLD,
  bm: BOLD,
};

export const FONT_COMMANDS: ReadonlySet<string> = new Set([
  ...Object.keys(ALPHABETS),
  "mathrm",
  "mathit",
  "mathsf",
  "mathtt",
  "mathnormal",
]);

export function applyFont(font: string, character: string): string {
  const alphabet = ALPHABETS[font];
  if (!alphabet) return character;
  const { upper, lower, digit, exceptions = {} } = alphabet;
  if (exceptions[character]) return exceptions[character];
  const shift = (start: number | undefined, first: string): string =>
    start === undefined
      ? character
      : String.fromCodePoint(start + character.charCodeAt(0) - first.charCodeAt(0));
  if (/^[A-Z]$/.test(character)) return shift(upper, "A");
  if (/^[a-z]$/.test(character)) return shift(lower, "a");
  return /^\d$/.test(character) ? shift(digit, "0") : character;
}
