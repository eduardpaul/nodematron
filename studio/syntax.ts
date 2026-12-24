// A service file's syntax, for the analyzer (reflect.ts): TypeScript parses it, and this gives the
// analyzer a small tree of plain objects with what it reads: expressions, statements and patterns,
// named as in ESTree, each with its place in the text. Types are left out, but for a parameter's.
//
// The parser is a child process (typescript/async). It starts with the first file, ~3 ms a file
// from then on and ~25 MB, and ends when nobody has parsed for a while. The program is that text
// alone: no libraries, nothing imported is read (typecheck.ts does that, in a process of its own).
// TypeScript reads a file that does not parse too: the tree has what could be read.
import type * as ast from "typescript/ast";
import { realTimers } from "../runtime/fake-clock.ts"; // real time, also under a test's fake clock
import { endCompiler, within } from "./typecheck.ts";

/** start, end: its text. pos: where the token before it ends (its comments are in between). */
export type Node = { type: string; start: number; end: number; pos: number; [key: string]: any };
export type SyntaxProblem = { message: string; start: number; end: number };
export type Syntax = { body: Node[]; errors: SyntaxProblem[] };

// Nothing says that the compiler's process died: it stops answering. A new one may take its time to
// start; one that has answered takes milliseconds, and replacing it too soon costs nothing.
const START_MS = 15_000;
const PARSE_MS = 3_000;
const IDLE_MS = 30_000;
/** The text's name for the compiler. Not the real one: a .js service may have types, as Bun runs it. */
const FILE = "/service.ts";

async function start() {
  const [api, fs, ast, { skipTrivia }] = await Promise.all([
    import("typescript/async"),
    import("typescript/fs"),
    import("typescript/ast"),
    import("typescript/ast/scanner"),
  ]);
  const { ModuleKind, ModuleDetectionKind, flattenDiagnosticMessage } = api;
  return {
    api: new api.API({ cwd: "/" }),
    ModuleKind,
    ModuleDetectionKind,
    flattenDiagnosticMessage,
    createFileSystemLayer: fs.createFileSystemLayer,
    ast,
    skipTrivia,
  };
}
type Compiler = Awaited<ReturnType<typeof start>>;

let running: { compiler: Promise<Compiler>; answered: boolean } | null = null;
let parsing = 0;
let idle: ReturnType<typeof setTimeout> | undefined;

/** Ends the compiler's process (the next parse starts another). */
export async function closeParser(): Promise<void> {
  const c = running;
  running = null;
  realTimers.clearTimeout(idle);
  await c?.compiler.then(({ api }) => endCompiler(api)).catch(() => {});
}

/** The syntax of a file's text. Rejects only when the compiler does not answer, twice. */
export async function parse(text: string): Promise<Syntax> {
  realTimers.clearTimeout(idle);
  parsing++;
  try {
    // a process that died or hangs is replaced, once: the same text gives the same tree
    return await attempt(text).catch(() => attempt(text));
  } finally {
    if (!--parsing) {
      idle = realTimers.setTimeout(closeParser, IDLE_MS);
      idle.unref?.();
    }
  }
}

async function attempt(text: string): Promise<Syntax> {
  running ??= { compiler: start(), answered: false };
  const mine = running;
  try {
    const syntax = await within(
      mine.answered ? PARSE_MS : START_MS,
      mine.compiler.then((c) => read(c, text)),
      "parsing",
    );
    mine.answered = true;
    return syntax;
  } catch (e) {
    if (running === mine) void closeParser();
    throw e;
  }
}

async function read(c: Compiler, text: string): Promise<Syntax> {
  const { ast } = c;
  const snapshot = await c.api.createSnapshot({
    fileSystem: c.createFileSystemLayer([[FILE, text]]),
    createPrograms: [
      {
        rootFiles: [FILE],
        compilerOptions: {
          noLib: true,
          noResolve: true,
          types: [],
          target: ast.ScriptTarget.ESNext,
          module: c.ModuleKind.ESNext,
          moduleDetection: c.ModuleDetectionKind.Force,
        },
      },
    ],
  });
  try {
    const [program] = snapshot.operation.createdPrograms;
    const [source, problems] = await Promise.all([
      program.getSourceFile(FILE),
      program.getSyntacticDiagnostics(),
    ]);
    if (!source) throw new Error("TypeScript gave no syntax tree");
    return {
      body: tree(c, source, text),
      errors: problems.map((d) => ({
        message: c.flattenDiagnosticMessage(d, "\n"),
        start: d.pos,
        end: d.end,
      })),
    };
  } finally {
    await snapshot.dispose();
  }
}

/** TypeScript's tree as the analyzer's. */
function tree({ ast, skipTrivia }: Compiler, source: ast.SourceFile, text: string): Node[] {
  const K = ast.SyntaxKind;
  type Of<T = ast.Node> = T | undefined;
  const startOf = (n: ast.Node) => skipTrivia(text, n.pos);
  const node = (n: ast.Node, type: string, fields: object = {}): Node => ({
    type,
    start: startOf(n),
    end: n.end,
    pos: n.pos,
    ...fields,
  });
  const list = (ns: readonly ast.Node[] | undefined) => (ns ?? []).map((n) => convert(n));
  const maybe = (n: Of) => (n ? convert(n) : null);
  /** Any other node: only what is inside matters. */
  const other = (n: ast.Node): Node => {
    const children: Node[] = [];
    n.forEachChild((c) => {
      if (!isType(c)) children.push(convert(c));
    });
    return node(n, K[n.kind] ?? "Unknown", { children });
  };
  const isType = (n: ast.Node) =>
    (n.kind >= K.FirstTypeNode && n.kind <= K.LastTypeNode) ||
    n.kind === K.TypeParameter ||
    n.kind === K.InterfaceDeclaration ||
    n.kind === K.TypeAliasDeclaration;

  const has = (n: ast.Node, kind: ast.SyntaxKind) =>
    !!(n as { modifiers?: readonly ast.Node[] }).modifiers?.some((m) => m.kind === kind);
  /** `export` and `default` are the statement around a declaration: it starts after them. */
  const exported = (n: ast.Node, declaration: Node): Node => {
    if (!has(n, K.ExportKeyword)) return declaration;
    const words = (n as { modifiers?: readonly ast.Node[] }).modifiers!.filter(
      (m) => m.kind === K.ExportKeyword || m.kind === K.DefaultKeyword,
    );
    const pos = Math.max(...words.map((w) => w.end));
    const inner = { ...declaration, start: skipTrivia(text, pos), pos };
    return has(n, K.DefaultKeyword)
      ? node(n, "ExportDefaultDeclaration", { declaration: inner })
      : node(n, "ExportNamedDeclaration", { declaration: inner, specifiers: [], source: null });
  };

  const param = (p: ast.ParameterDeclaration): Node => {
    const t = p.type;
    const name = t?.kind === K.TypeReference ? (t as ast.TypeReferenceNode).typeName : undefined;
    const annotation = t && {
      typeAnnotation: {
        typeAnnotation: node(t, name ? "TSTypeReference" : "Type", {
          typeName: name?.kind === K.Identifier ? convert(name) : null,
        }),
      },
    };
    const whole = { start: startOf(p), end: p.end, pos: p.pos };
    let out: Node;
    if (p.dotDotDotToken) out = node(p, "RestElement", { argument: convert(p.name) });
    else if (p.initializer)
      out = node(p, "AssignmentPattern", {
        left: { ...convert(p.name), ...annotation, end: (t ?? p.name).end },
        right: convert(p.initializer),
      });
    else out = { ...convert(p.name), ...annotation, ...whole };
    return p.modifiers?.length ? node(p, "TSParameterProperty", { parameter: out }) : out;
  };
  const fn = (n: ast.Node, type: string, at?: number): Node => {
    const f = n as ast.FunctionLikeDeclaration;
    return {
      ...node(n, type, {
        id: at === undefined && "name" in f ? maybe(f.name) : null,
        async: has(n, K.AsyncKeyword),
        params: f.parameters.map(param),
        body: maybe(f.body as Of),
      }),
      // a method's function starts at its parameters
      ...(at === undefined ? {} : { start: skipTrivia(text, at), pos: at }),
    };
  };
  const key = (name: ast.PropertyName) =>
    name.kind === K.ComputedPropertyName
      ? { computed: true, key: convert((name as ast.ComputedPropertyName).expression) }
      : { computed: false, key: convert(name) };
  const method = (n: ast.Node, type: "Property" | "MethodDefinition"): Node => {
    const m = n as ast.MethodDeclaration;
    const kind = n.kind === K.GetAccessor ? "get" : n.kind === K.SetAccessor ? "set" : null;
    return node(n, type, {
      ...key(m.name),
      kind: kind ?? (type === "Property" ? "init" : "method"),
      method: !kind,
      value: m.body ? fn(n, "FunctionExpression", (m.postfixToken ?? m.name).end) : null,
    });
  };
  const KINDS: Record<number, string> = {
    [ast.NodeFlags.Let]: "let",
    [ast.NodeFlags.Const]: "const",
    [ast.NodeFlags.Using]: "using",
    [ast.NodeFlags.AwaitUsing]: "await using",
  };
  const variables = (n: ast.Node, l: ast.VariableDeclarationList): Node =>
    node(n, "VariableDeclaration", {
      kind: KINDS[l.flags & ast.NodeFlags.BlockScoped] ?? "var",
      declarations: l.declarations.map((d) =>
        node(d, "VariableDeclarator", {
          id: { ...convert(d.name), end: (d.type ?? d.name).end },
          init: maybe(d.initializer),
        }),
      ),
    });
  /** What is assigned to: `{ a, b: [c] }` there is a pattern, not an object. */
  const target = (n: ast.Node): Node => {
    if (n.kind === K.ArrayLiteralExpression)
      return node(n, "ArrayPattern", {
        elements: (n as ast.ArrayLiteralExpression).elements.map((e) =>
          e.kind === K.OmittedExpression ? null : target(e),
        ),
      });
    if (n.kind === K.ObjectLiteralExpression)
      return node(n, "ObjectPattern", {
        properties: (n as ast.ObjectLiteralExpression).properties.map((p) => {
          if (p.kind === K.PropertyAssignment) {
            const { name, initializer } = p as ast.PropertyAssignment;
            return node(p, "Property", { ...key(name), value: target(initializer) });
          }
          return p.kind === K.SpreadAssignment
            ? node(p, "RestElement", { argument: target((p as ast.SpreadAssignment).expression) })
            : convert(p);
        }),
      });
    if (n.kind === K.SpreadElement)
      return node(n, "RestElement", { argument: target((n as ast.SpreadElement).expression) });
    if (n.kind === K.BinaryExpression) {
      const b = n as ast.BinaryExpression;
      if (b.operatorToken.kind === K.EqualsToken)
        return node(n, "AssignmentPattern", { left: target(b.left), right: convert(b.right) });
    }
    return convert(n);
  };
  const LOGICAL = new Set([K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken]);
  const operator = (n: ast.Node) => text.slice(startOf(n), n.end);

  function convert(n0: ast.Node): Node {
    switch (n0.kind) {
      // ---- names and values
      case K.Identifier:
      case K.PrivateIdentifier:
        return node(n0, "Identifier", { name: (n0 as ast.Identifier).text });
      case K.StringLiteral:
        return node(n0, "Literal", { value: (n0 as ast.StringLiteral).text });
      case K.NumericLiteral:
        return node(n0, "Literal", { value: Number((n0 as ast.NumericLiteral).text) });
      case K.TrueKeyword:
      case K.FalseKeyword:
        return node(n0, "Literal", { value: n0.kind === K.TrueKeyword });
      case K.NullKeyword:
        return node(n0, "Literal", { value: null });
      case K.BigIntLiteral: {
        const digits = (n0 as ast.BigIntLiteral).text.replace(/n$/, "");
        return node(n0, "Literal", { value: BigInt(digits) });
      }
      case K.RegularExpressionLiteral:
        return node(n0, "Literal", { value: regExp((n0 as ast.RegularExpressionLiteral).text) });
      case K.NoSubstitutionTemplateLiteral: {
        const cooked = (n0 as ast.NoSubstitutionTemplateLiteral).text;
        return node(n0, "TemplateLiteral", { quasis: [{ value: { cooked } }], expressions: [] });
      }
      case K.TemplateExpression: {
        const n = n0 as ast.TemplateExpression;
        const parts = [n.head, ...n.templateSpans.map((s) => s.literal)];
        return node(n, "TemplateLiteral", {
          quasis: parts.map((p) => ({ value: { cooked: p.text } })),
          expressions: n.templateSpans.map((s) => convert(s.expression)),
        });
      }
      case K.ArrayLiteralExpression:
        return node(n0, "ArrayExpression", {
          elements: (n0 as ast.ArrayLiteralExpression).elements.map((e) =>
            e.kind === K.OmittedExpression ? null : convert(e),
          ),
        });
      case K.ObjectLiteralExpression:
        return node(n0, "ObjectExpression", {
          properties: list((n0 as ast.ObjectLiteralExpression).properties),
        });
      case K.PropertyAssignment: {
        const n = n0 as ast.PropertyAssignment;
        const value = convert(n.initializer);
        return node(n, "Property", { ...key(n.name), kind: "init", method: false, value });
      }
      case K.ShorthandPropertyAssignment: {
        const n = n0 as ast.ShorthandPropertyAssignment;
        const name = convert(n.name);
        const byDefault = n.objectAssignmentInitializer;
        return node(n, "Property", {
          computed: false,
          key: name,
          kind: "init",
          method: false,
          value: byDefault
            ? node(n, "AssignmentPattern", { left: name, right: convert(byDefault) })
            : name,
        });
      }
      case K.SpreadAssignment:
      case K.SpreadElement:
        return node(n0, "SpreadElement", {
          argument: convert((n0 as ast.SpreadElement).expression),
        });
      case K.MethodDeclaration:
      case K.GetAccessor:
      case K.SetAccessor:
        return method(
          n0,
          n0.parent.kind === K.ObjectLiteralExpression ? "Property" : "MethodDefinition",
        );
      case K.Constructor: {
        const words = (n0 as ast.ConstructorDeclaration).modifiers;
        const at = skipTrivia(text, words?.at(-1)?.end ?? n0.pos) + "constructor".length;
        return node(n0, "MethodDefinition", {
          kind: "constructor",
          value: (n0 as ast.ConstructorDeclaration).body ? fn(n0, "FunctionExpression", at) : null,
        });
      }

      // ---- patterns
      case K.ObjectBindingPattern:
        return node(n0, "ObjectPattern", {
          properties: list((n0 as ast.ObjectBindingPattern).elements),
        });
      case K.ArrayBindingPattern:
        return node(n0, "ArrayPattern", {
          elements: (n0 as ast.ArrayBindingPattern).elements.map((e) =>
            (e as ast.BindingElement).name ? convert(e) : null,
          ),
        });
      case K.BindingElement: {
        const n = n0 as ast.BindingElement;
        const name = maybe(n.name);
        if (n.dotDotDotToken) return node(n, "RestElement", { argument: name });
        const value = n.initializer
          ? node(n.name ?? n, "AssignmentPattern", { left: name, right: convert(n.initializer) })
          : name;
        if (value && n.initializer) value.end = n.end;
        if (n.parent.kind === K.ArrayBindingPattern) return value ?? other(n);
        const as = n.propertyName ? key(n.propertyName) : { computed: false, key: name };
        return node(n, "Property", { ...as, kind: "init", method: false, value });
      }

      // ---- expressions
      case K.ParenthesizedExpression:
        return wrapper(n0, "ParenthesizedExpression");
      case K.AsExpression:
        return wrapper(n0, "TSAsExpression");
      case K.SatisfiesExpression:
        return wrapper(n0, "TSSatisfiesExpression");
      case K.NonNullExpression:
        return wrapper(n0, "TSNonNullExpression");
      case K.TypeAssertionExpression:
        return wrapper(n0, "TSTypeAssertion");
      case K.PropertyAccessExpression: {
        const n = n0 as ast.PropertyAccessExpression;
        return node(n, "MemberExpression", {
          object: convert(n.expression),
          property: convert(n.name),
          computed: false,
        });
      }
      case K.ElementAccessExpression: {
        const n = n0 as ast.ElementAccessExpression;
        return node(n, "MemberExpression", {
          object: convert(n.expression),
          property: maybe(n.argumentExpression),
          computed: true,
        });
      }
      case K.CallExpression: {
        const n = n0 as ast.CallExpression;
        return node(
          n,
          n.expression.kind === K.ImportKeyword ? "ImportExpression" : "CallExpression",
          {
            callee: convert(n.expression),
            arguments: list(n.arguments),
          },
        );
      }
      case K.NewExpression: {
        const n = n0 as ast.NewExpression;
        return node(n, "NewExpression", {
          callee: convert(n.expression),
          arguments: list(n.arguments),
        });
      }
      case K.AwaitExpression:
        return node(n0, "AwaitExpression", {
          argument: convert((n0 as ast.AwaitExpression).expression),
        });
      case K.PrefixUnaryExpression:
      case K.PostfixUnaryExpression: {
        const n = n0 as ast.PrefixUnaryExpression | ast.PostfixUnaryExpression;
        const steps = n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken;
        return node(n, steps ? "UpdateExpression" : "UnaryExpression", {
          operator: ast.tokenToString(n.operator),
          argument: convert(n.operand),
        });
      }
      case K.BinaryExpression: {
        const n = n0 as ast.BinaryExpression;
        const op = n.operatorToken.kind;
        if (op === K.CommaToken) return other(n);
        const assigns = op >= K.FirstAssignment && op <= K.LastAssignment;
        return node(
          n,
          assigns
            ? "AssignmentExpression"
            : LOGICAL.has(op)
              ? "LogicalExpression"
              : "BinaryExpression",
          {
            left: op === K.EqualsToken ? target(n.left) : convert(n.left),
            operator: operator(n.operatorToken),
            right: convert(n.right),
          },
        );
      }
      case K.ConditionalExpression: {
        const n = n0 as ast.ConditionalExpression;
        return node(n, "ConditionalExpression", {
          test: convert(n.condition),
          consequent: convert(n.whenTrue),
          alternate: convert(n.whenFalse),
        });
      }
      case K.ArrowFunction:
        return fn(n0, "ArrowFunctionExpression");
      case K.FunctionExpression:
        return fn(n0, "FunctionExpression");
      case K.ClassExpression:
        return { ...other(n0), type: "ClassExpression" };

      // ---- statements
      case K.ExpressionStatement:
        return wrapper(n0, "ExpressionStatement");
      case K.VariableStatement:
        return exported(n0, variables(n0, (n0 as ast.VariableStatement).declarationList));
      case K.VariableDeclarationList:
        return variables(n0, n0 as ast.VariableDeclarationList);
      case K.FunctionDeclaration:
        return exported(
          n0,
          // without a body: an overload, or declared elsewhere
          fn(
            n0,
            (n0 as ast.FunctionDeclaration).body ? "FunctionDeclaration" : "TSDeclareFunction",
          ),
        );
      case K.ClassDeclaration:
        return exported(n0, { ...other(n0), type: "ClassDeclaration" });
      case K.Block:
        return node(n0, "BlockStatement", { body: list((n0 as ast.Block).statements) });
      case K.IfStatement: {
        const n = n0 as ast.IfStatement;
        return node(n, "IfStatement", {
          test: convert(n.expression),
          consequent: convert(n.thenStatement),
          alternate: maybe(n.elseStatement),
        });
      }
      case K.ForOfStatement:
      case K.ForInStatement: {
        const n = n0 as ast.ForOfStatement | ast.ForInStatement;
        return node(n, n0.kind === K.ForOfStatement ? "ForOfStatement" : "ForInStatement", {
          left: target(n.initializer),
          right: convert(n.expression),
          body: convert(n.statement),
        });
      }
      case K.ForStatement: {
        const n = n0 as ast.ForStatement;
        return node(n, "ForStatement", {
          init: maybe(n.initializer),
          test: maybe(n.condition),
          update: maybe(n.incrementor),
          body: convert(n.statement),
        });
      }
      case K.WhileStatement:
      case K.DoStatement: {
        const n = n0 as ast.WhileStatement | ast.DoStatement;
        return node(n, n0.kind === K.DoStatement ? "DoWhileStatement" : "WhileStatement", {
          test: convert(n.expression),
          body: convert(n.statement),
        });
      }
      case K.SwitchStatement: {
        const n = n0 as ast.SwitchStatement;
        return node(n, "SwitchStatement", {
          discriminant: convert(n.expression),
          cases: n.caseBlock.clauses.map((c) =>
            node(c, "SwitchCase", {
              test: c.kind === K.CaseClause ? convert((c as ast.CaseClause).expression) : null,
              consequent: list(c.statements),
            }),
          ),
        });
      }
      case K.TryStatement: {
        const n = n0 as ast.TryStatement;
        return node(n, "TryStatement", {
          block: convert(n.tryBlock),
          handler: n.catchClause
            ? node(n.catchClause, "CatchClause", { body: convert(n.catchClause.block) })
            : null,
          finalizer: maybe(n.finallyBlock),
        });
      }
      case K.ReturnStatement:
      case K.ThrowStatement:
        return node(n0, n0.kind === K.ReturnStatement ? "ReturnStatement" : "ThrowStatement", {
          argument: maybe((n0 as ast.ReturnStatement).expression),
        });
      case K.LabeledStatement:
        return node(n0, "LabeledStatement", {
          body: convert((n0 as ast.LabeledStatement).statement),
        });
      case K.EmptyStatement:
      case K.BreakStatement:
      case K.ContinueStatement:
        return node(n0, K[n0.kind]!);

      // ---- imports and exports
      case K.ImportDeclaration: {
        const n = n0 as ast.ImportDeclaration;
        const clause = n.importClause;
        const named = clause?.namedBindings;
        const locals = [
          clause?.name,
          ...(named?.kind === K.NamespaceImport
            ? [(named as ast.NamespaceImport).name]
            : ((named as ast.NamedImports | undefined)?.elements.map((e) => e.name) ?? [])),
        ];
        return node(n, "ImportDeclaration", {
          source: convert(n.moduleSpecifier),
          specifiers: locals.flatMap((l) => (l ? [{ local: convert(l) }] : [])),
        });
      }
      case K.ExportDeclaration: {
        const n = n0 as ast.ExportDeclaration;
        const source = maybe(n.moduleSpecifier);
        if (n.exportClause?.kind !== K.NamedExports)
          return node(n, "ExportAllDeclaration", { source });
        const names = (n.exportClause as ast.NamedExports).elements;
        return node(n, "ExportNamedDeclaration", {
          declaration: null,
          source,
          specifiers: names.map((e) => ({ exported: convert(e.name) })),
        });
      }
      case K.ExportAssignment: {
        const n = n0 as ast.ExportAssignment;
        return node(n, n.isExportEquals ? "TSExportAssignment" : "ExportDefaultDeclaration", {
          declaration: convert(n.expression),
        });
      }
    }
    return isType(n0) ? node(n0, "Type") : other(n0);
  }
  const wrapper = (n: ast.Node, type: string) =>
    node(n, type, { expression: convert((n as ast.ParenthesizedExpression).expression) });

  return list(source.statements);
}

/** The value of a regular expression's code; null when this runtime does not take it. */
function regExp(code: string): RegExp | null {
  const end = code.lastIndexOf("/");
  try {
    return new RegExp(code.slice(1, end), code.slice(end + 1));
  } catch {
    return null;
  }
}
