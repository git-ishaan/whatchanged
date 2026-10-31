import { createHash } from "node:crypto";
import { parse, type ParserPlugin } from "@babel/parser";
import type { CallExpression, Expression, Node, StringLiteral } from "@babel/types";
import type { Capability, Fact } from "../model.js";

export type JsScan = { ok: true; facts: Fact[] } | { ok: false; reason: string };

const NETWORK_MODULES: Record<string, string> = {
  http: "http module",
  https: "https module",
  http2: "http2 module",
  net: "net module (raw sockets)",
  tls: "tls module",
  dgram: "dgram module (UDP)",
  dns: "dns module",
  undici: "undici",
  axios: "axios",
  "node-fetch": "node-fetch",
  "cross-fetch": "cross-fetch",
  "isomorphic-fetch": "isomorphic-fetch",
  "make-fetch-happen": "make-fetch-happen",
  "minipass-fetch": "minipass-fetch",
  got: "got",
  ky: "ky",
  ofetch: "ofetch",
  needle: "needle",
  phin: "phin",
  request: "request",
  superagent: "superagent",
  ws: "ws (WebSocket)",
  "socket.io-client": "socket.io-client",
};
const NETWORK_GLOBALS: Record<string, string> = { fetch: "fetch()", XMLHttpRequest: "XMLHttpRequest", WebSocket: "WebSocket", EventSource: "EventSource" };
const PROCESS_MODULES: Record<string, string> = { child_process: "child_process", cluster: "cluster (forks processes)" };
const FS_MODULES = new Set(["fs", "fs/promises", "graceful-fs", "fs-extra", "original-fs"]);
const FS_WRITE = new Set([
  "writeFile", "writeFileSync", "appendFile", "appendFileSync", "rm", "rmSync", "rmdir", "rmdirSync", "unlink", "unlinkSync",
  "rename", "renameSync", "chmod", "chmodSync", "lchmod", "lchmodSync", "chown", "chownSync", "lchown", "lchownSync",
  "copyFile", "copyFileSync", "cp", "cpSync", "mkdir", "mkdirSync", "mkdtemp", "mkdtempSync", "createWriteStream",
  "symlink", "symlinkSync", "link", "linkSync", "truncate", "truncateSync", "ftruncate", "ftruncateSync", "utimes", "utimesSync",
  "write", "writeSync", "writev", "writevSync",
  // fs-extra
  "outputFile", "outputFileSync", "outputJson", "outputJsonSync", "writeJson", "writeJsonSync", "remove", "removeSync",
  "emptyDir", "emptyDirSync", "ensureDir", "ensureDirSync", "ensureFile", "ensureFileSync", "move", "moveSync", "copy", "copySync",
]);
const FS_OPEN = new Set(["open", "openSync", "createWriteStream"]);
/** Write methods distinctive enough to count on any object: bundled code often loses the `fs` binding. */
const FS_WRITE_ANY_OBJECT = new Set(["writeFileSync", "appendFileSync", "createWriteStream", "unlinkSync", "rmSync", "rmdirSync", "renameSync", "chmodSync", "copyFileSync", "symlinkSync", "truncateSync"]);

/** Strings that name a host but aren't network destinations: namespaces, schema ids, documentation placeholders. */
const IGNORED_HOSTS = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|(?:[a-z0-9-]+\.)*example\.(?:com|org|net)|www\.w3\.org|json-schema\.org)$/;
const URL_PATTERN = /\b(?:https?|wss?):\/\/((?:[a-z0-9-]+\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]|localhost)(?::\d+)?(?:[/?#][^\s"'`<>]*)?/gi;

const MAX_FILE = 20 * 1024 * 1024;

export function scanJs(path: string, text: string): JsScan {
  if (text.length > MAX_FILE) return { ok: false, reason: `larger than ${MAX_FILE / 1024 / 1024} MB` };
  const ast = parseFile(path, text);
  if (!ast) return { ok: false, reason: "could not be parsed as JavaScript" };
  const facts: Fact[] = [];
  const add = (capability: Capability, detail: string, node: Node, sample?: string) => {
    const fact: Fact = { capability, detail, file: path, line: node.loc?.start.line ?? 1 };
    if (sample !== undefined) fact.sample = sample;
    facts.push(fact);
  };

  // File-level bindings: which local names refer to fs, or to a write method imported from fs.
  // ponytail: names aren't scoped, so a shadowed `fs` still counts; that can only add facts, never hide one.
  const fsNames = new Set<string>();
  const fsWriteNames = new Map<string, string>();
  const moduleOf = (node: Node | null | undefined): string | undefined => {
    if (!node) return undefined;
    if (node.type === "CallExpression" && isRequire(node)) return literalString(node.arguments[0] as Expression);
    return undefined;
  };
  const bind = (id: Node, module: string | undefined) => {
    if (!module || !FS_MODULES.has(normalizeModule(module))) return;
    if (id.type === "Identifier") fsNames.add(id.name);
    if (id.type === "ObjectPattern") {
      for (const p of id.properties) {
        if (p.type !== "ObjectProperty" || p.key.type !== "Identifier") continue;
        const local = p.value.type === "Identifier" ? p.value.name : undefined;
        if (!local) continue;
        if (p.key.name === "promises") fsNames.add(local);
        else if (FS_WRITE.has(p.key.name)) {
          fsWriteNames.set(local, p.key.name);
          add("fs-write", `fs.${p.key.name}`, p);
        }
      }
    }
  };
  // Names bound to process.env: `const {env} = process`, `import {env} from "process"`, `const env = process.env`.
  const envNames = new Set<string>();

  let obfuscatorNames = 0;
  let obfuscatorNode: Node | undefined;

  walk(ast, (node, parent) => {
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "ExportNamedDeclaration": {
        const source = node.source?.value;
        if (!source) break;
        moduleFacts(source, node, add);
        if (node.type === "ImportDeclaration" && FS_MODULES.has(normalizeModule(source))) {
          for (const s of node.specifiers) {
            if (s.type !== "ImportSpecifier") fsNames.add(s.local.name);
            else {
              const imported = s.imported.type === "Identifier" ? s.imported.name : s.imported.value;
              if (imported === "promises") fsNames.add(s.local.name);
              else if (FS_WRITE.has(imported)) {
                fsWriteNames.set(s.local.name, imported);
                add("fs-write", `fs.${imported}`, s);
              }
            }
          }
        }
        // export { rmSync } from "fs": the module hands out fs write functions.
        if (node.type === "ExportNamedDeclaration" && FS_MODULES.has(normalizeModule(source))) {
          for (const s of node.specifiers) {
            const local = s.type === "ExportSpecifier" ? (s.local.type === "Identifier" ? s.local.name : s.local.value) : undefined;
            if (local && FS_WRITE.has(local)) add("fs-write", `fs.${local}`, s);
          }
        }
        if (node.type === "ImportDeclaration" && normalizeModule(source) === "process") {
          for (const s of node.specifiers) {
            const imported = s.type === "ImportSpecifier" ? (s.imported.type === "Identifier" ? s.imported.name : s.imported.value) : undefined;
            if (imported === "env") envNames.add(s.local.name);
          }
        }
        break;
      }
      case "VariableDeclarator":
        bind(node.id, moduleOf(node.init));
        if (node.id.type === "ObjectPattern" && node.init?.type === "Identifier" && node.init.name === "process") {
          for (const p of node.id.properties) {
            if (p.type === "ObjectProperty" && p.key.type === "Identifier" && p.key.name === "env" && p.value.type === "Identifier") envNames.add(p.value.name);
          }
        }
        if (node.id.type === "Identifier" && node.init?.type === "MemberExpression" && isProcessEnv(node.init)) envNames.add(node.id.name);
        // const fs = require("fs").promises
        if (node.init?.type === "MemberExpression" && memberName(node.init) === "promises") bind(node.id, moduleOf(node.init.object));
        break;
      case "AssignmentExpression":
        if (node.left.type === "Identifier") bind(node.left, moduleOf(node.right));
        break;
      case "CallExpression":
        callFacts(node, add, fsNames, fsWriteNames);
        break;
      case "ImportExpression": {
        const source = literalString(node.source);
        if (source !== undefined) moduleFacts(source, node, add);
        else add("dynamic-code", "import(computed)", node);
        break;
      }
      case "NewExpression":
        if (node.callee.type === "Identifier") {
          const name = node.callee.name;
          if (NETWORK_GLOBALS[name] && name !== "fetch") add("network", NETWORK_GLOBALS[name], node);
          if (name === "Function" && !isGlobalThisLookup(node)) add("dynamic-code", "new Function", node);
          if (name === "Worker" && hasEvalOption(node.arguments[1])) add("process", "worker_threads Worker with eval", node);
        }
        break;
      case "MemberExpression":
        envFacts(node, parent, add);
        if (node.object.type === "Identifier" && envNames.has(node.object.name)) {
          const key = memberName(node);
          add("env", key !== undefined ? `process.env.${key}` : "process.env[computed]", node);
        }
        break;
      case "BinaryExpression":
        // "FORCE_COLOR" in env
        if (node.operator === "in" && node.right.type === "Identifier" && envNames.has(node.right.name)) {
          const key = literalString(node.left as Expression);
          add("env", key !== undefined ? `process.env.${key}` : "process.env[computed]", node);
        }
        break;
      case "StringLiteral":
        stringFacts(node.value, node.extra?.raw as string | undefined, node, add);
        break;
      case "TemplateElement":
        stringFacts(node.value.cooked ?? node.value.raw, node.value.raw, node, add);
        break;
      case "Identifier":
        if (/^_0x[0-9a-f]{4,6}$/.test(node.name) && ++obfuscatorNames === 1) obfuscatorNode = node;
        break;
      default:
        break;
    }
  });
  if (obfuscatorNames >= 10 && obfuscatorNode) add("obfuscation", "obfuscator-style names (_0x…)", obfuscatorNode);
  return { ok: true, facts };
}

function parseFile(path: string, text: string) {
  const ts = /\.[mc]?tsx?$/.test(path);
  const attempt = (plugins: ParserPlugin[]) => {
    try {
      return parse(text, {
        sourceType: "unambiguous",
        plugins,
        errorRecovery: true,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        allowImportExportEverywhere: true,
        allowSuperOutsideMethod: true,
        allowUndeclaredExports: true,
      });
    } catch {
      return undefined;
    }
  };
  // Plain .js is tried without JSX first: JSX parsing misreads some valid JavaScript (`a < b > c`).
  if (ts) return attempt(/\.tsx$/.test(path) ? ["typescript", "jsx"] : ["typescript"]) ?? attempt(["typescript", "jsx"]);
  return attempt([]) ?? attempt(["jsx"]);
}

type Add = (capability: Capability, detail: string, node: Node, sample?: string) => void;

function moduleFacts(raw: string, node: Node, add: Add): void {
  const module = normalizeModule(raw);
  if (NETWORK_MODULES[module]) add("network", NETWORK_MODULES[module], node);
  if (PROCESS_MODULES[module]) add("process", PROCESS_MODULES[module], node);
  if (module === "vm") add("dynamic-code", "vm module", node);
  if (module.endsWith(".node")) add("native", `loads ${raw}`, node);
}

function callFacts(node: CallExpression, add: Add, fsNames: Set<string>, fsWriteNames: Map<string, string>): void {
  const callee = node.callee;
  if (isRequire(node)) {
    const arg = node.arguments[0] as Expression | undefined;
    const source = literalString(arg);
    if (source !== undefined) moduleFacts(source, node, add);
    else if (arg) add("dynamic-code", "require(computed)", node);
    return;
  }
  if (callee.type === "Identifier") {
    if (callee.name === "eval") add("dynamic-code", isPackedEval(node) ? "packed eval(function(p,a,c,k,e,…))" : "eval", node);
    if (callee.name === "eval" && isPackedEval(node)) add("obfuscation", "packed eval(function(p,a,c,k,e,…))", node);
    if (callee.name === "Function" && !isGlobalThisLookup(node)) add("dynamic-code", "new Function", node);
    if (callee.name === "fetch") add("network", "fetch()", node);
    const fsWrite = fsWriteNames.get(callee.name) ?? (FS_WRITE_ANY_OBJECT.has(callee.name) ? callee.name : undefined);
    if (fsWrite) add("fs-write", `fs.${fsWrite}`, node);
    return;
  }
  if (callee.type !== "MemberExpression") return;
  const method = memberName(callee);
  if (!method) return;
  const object = callee.object;
  const objectName = object.type === "Identifier" ? object.name : undefined;

  if ((objectName === "globalThis" || objectName === "window" || objectName === "self") && method === "fetch") add("network", "fetch()", node);
  if (objectName === "navigator" && method === "sendBeacon") add("network", "navigator.sendBeacon", node);
  if (objectName === "process" && method === "kill") add("process", "process.kill", node);
  if (objectName === "process" && method === "dlopen") add("native", "process.dlopen", node);
  if (objectName === "String" && method === "fromCharCode" && node.arguments.length >= 20 && node.arguments.every((a) => a.type === "NumericLiteral")) {
    add("obfuscation", `String.fromCharCode with ${node.arguments.length} codes`, node);
  }
  if (objectName === "vm" || (object.type === "CallExpression" && isRequire(object) && normalizeModule(literalString(object.arguments[0] as Expression) ?? "") === "vm")) {
    if (/^(?:runIn|compileFunction|Script)/.test(method)) add("dynamic-code", `vm.${method}`, node);
  }

  const onFs =
    (objectName !== undefined && fsNames.has(objectName)) ||
    (object.type === "CallExpression" && isRequire(object) && FS_MODULES.has(normalizeModule(literalString(object.arguments[0] as Expression) ?? ""))) ||
    (object.type === "MemberExpression" && memberName(object) === "promises" && object.object.type === "Identifier" && fsNames.has(object.object.name));
  if (FS_OPEN.has(method) && method !== "createWriteStream") {
    if (onFs && opensForWrite(node.arguments[1])) add("fs-write", `fs.${method} for writing`, node);
    return;
  }
  if ((onFs && FS_WRITE.has(method)) || FS_WRITE_ANY_OBJECT.has(method)) add("fs-write", `fs.${method}`, node);
}

/** process.env.NAME, process.env["NAME"], destructuring, or the whole object. */
function envFacts(node: Node & { type: "MemberExpression" }, parent: Node | undefined, add: Add): void {
  if (!isProcessEnv(node)) return;
  if (parent?.type === "MemberExpression" && parent.object === node) {
    const key = memberName(parent);
    add("env", key !== undefined ? `process.env.${key}` : "process.env[computed]", node);
    return;
  }
  if (parent?.type === "VariableDeclarator" && parent.init === node && parent.id.type === "ObjectPattern") {
    const keys = parent.id.properties.map((p) => (p.type === "ObjectProperty" && p.key.type === "Identifier" ? p.key.name : undefined));
    if (keys.every((k) => k !== undefined)) {
      for (const k of keys) add("env", `process.env.${k}`, node);
      return;
    }
  }
  if (parent?.type === "UnaryExpression" && parent.operator === "typeof") return;
  if (parent?.type === "BinaryExpression" && parent.operator === "in" && parent.right === node) {
    const key = literalString(parent.left as Expression);
    add("env", key !== undefined ? `process.env.${key}` : "process.env[computed]", node);
    return;
  }
  add("env", "process.env (all keys)", node);
}

function stringFacts(value: string, raw: string | undefined, node: Node, add: Add): void {
  if (value.length >= 8) {
    for (const m of value.matchAll(URL_PATTERN)) {
      const host = (m[1] ?? "").toLowerCase();
      if (!IGNORED_HOSTS.test(host)) add("url", host, node, m[0].slice(0, 200));
    }
  }
  if (value.length >= 200 && !value.startsWith("data:image/") && !value.startsWith("data:font/") && !value.includes("sourceMappingURL")) {
    const tag = `#${createHash("sha1").update(value).digest("hex").slice(0, 8)}`;
    const size = `${value.length.toLocaleString("en-US")} chars`;
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(value) && entropy(value) > 5) add("obfuscation", `base64 blob, ${size} (${tag})`, node);
    else if (/^(?:[0-9a-fA-F]{2})+$/.test(value) && value.length >= 400) add("obfuscation", `hex blob, ${size} (${tag})`, node);
    else if (!/\s/.test(value) && entropy(value) > 5.3) add("obfuscation", `high-entropy string, ${size} (${tag})`, node);
  }
  if (raw && raw.length >= 80) {
    const escapes = raw.match(/\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]+\})/g)?.length ?? 0;
    if (escapes >= 40 && (escapes * 4) / raw.length > 0.5) {
      add("obfuscation", `escaped string, ${escapes} \\x/\\u escapes (#${createHash("sha1").update(raw).digest("hex").slice(0, 8)})`, node);
    }
  }
}

/** Shannon entropy in bits per character. */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** `Function("return this")()` is the standard pre-globalThis lookup, not code generation. */
function isGlobalThisLookup(node: { arguments: Node[] }): boolean {
  if (node.arguments.length !== 1) return false;
  const text = literalString(node.arguments[0] as Expression);
  return text !== undefined && /^\s*return\s+this;?\s*$/.test(text);
}

function isPackedEval(node: CallExpression): boolean {
  // eval(function(p,a,c,k,e,d){…}(…)): the packer is called right away, so it's the argument's callee.
  const arg = node.arguments[0];
  const fn = arg?.type === "CallExpression" ? arg.callee : arg;
  if (!fn || fn.type !== "FunctionExpression") return false;
  const names = fn.params.map((p) => (p.type === "Identifier" ? p.name : "")).join(",");
  return names.startsWith("p,a,c,k,e");
}

function hasEvalOption(node: Node | undefined): boolean {
  return node?.type === "ObjectExpression" && node.properties.some((p) => p.type === "ObjectProperty" && p.key.type === "Identifier" && p.key.name === "eval" && p.value.type === "BooleanLiteral" && p.value.value);
}

function opensForWrite(flags: Node | undefined): boolean {
  const text = literalString(flags as Expression | undefined);
  return text !== undefined ? /[wa+]/.test(text) : flags !== undefined && flags.type !== "NumericLiteral";
}

const isProcessEnv = (node: Node & { type: "MemberExpression" }) => node.object.type === "Identifier" && node.object.name === "process" && memberName(node) === "env";

function isRequire(node: CallExpression): boolean {
  const c = node.callee;
  if (c.type === "Identifier") return c.name === "require";
  // module.require("x") and require.call are rare; createRequire()(…) results are plain identifiers named anything.
  return c.type === "MemberExpression" && c.object.type === "Identifier" && c.object.name === "module" && memberName(c) === "require";
}

function memberName(node: Node & { type: "MemberExpression" | "OptionalMemberExpression" }): string | undefined {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.property.type === "StringLiteral") return node.property.value;
  return undefined;
}

function literalString(node: Expression | undefined | null): string | undefined {
  if (!node) return undefined;
  if (node.type === "StringLiteral") return (node as StringLiteral).value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

/** "node:fs/promises" → "fs/promises"; "lodash/get" → "lodash"; "@scope/pkg/x" → "@scope/pkg". */
function normalizeModule(raw: string): string {
  const name = raw.replace(/^node:/, "");
  if (name === "fs/promises") return name;
  if (name.endsWith(".node")) return name;
  const parts = name.split("/");
  return name.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? name);
}

const SKIP_KEYS = new Set(["loc", "start", "end", "extra", "leadingComments", "trailingComments", "innerComments", "comments", "tokens", "errors"]);

/** Depth-first walk without recursion: bundled code nests deeply enough to overflow the call stack. */
function walk(root: Node, visit: (node: Node, parent: Node | undefined) => void): void {
  const stack: [Node, Node | undefined][] = [[root, undefined]];
  while (stack.length > 0) {
    const [node, parent] = stack.pop() as [Node, Node | undefined];
    visit(node, parent);
    const children: Node[] = [];
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const child of value) if (isNode(child)) children.push(child);
      } else if (isNode(value)) children.push(value);
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push([children[i] as Node, node]);
  }
}

const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";
