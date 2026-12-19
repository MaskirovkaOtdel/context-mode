// D-B1-EXCLUDE-1 (#1562, #1511, #1503): contextMode.excludeTools outside the Pi family. Pi reads the key from
// its own settings in its entry (entries/pi.ts, D-R54-PI-META-1); every other host's entry read no settings at
// all, so the key existed for 2 of 11 hosts while core already honours result.keep for all of them
// (hooks/dispatch postReplace). This module is the one shared reader: the host's own settings files, the same
// contextMode.excludeTools key, exact host tool names. Read on each PostToolUse, so a settings change counts
// at once; a missing file, an unparsable file or a wrong-shaped value is skipped (the D-1470-SETTINGS-SKIP-1
// rule user-deny.ts follows), and no file at all is the empty list: the default replace.
// D-CI-PERF-3: node:fs through getBuiltinModule, as in user-deny.ts.
const { readFileSync } = process.getBuiltinModule("node:fs") as typeof import("node:fs");
import { join } from "node:path";
import type { AgentId } from "../contracts/agents.ts";
import { AGENT_HOME_DIR, CONFIG_JSON_FILE, CONFIG_TOML_FILE, OPENCODE_CONFIG_FILES, SETTINGS_FILE, VSCODE_SETTINGS_FILE } from "../contracts/constants.ts";
import { claudeDirOf, codexDirOf, copilotDirOf, geminiDirOf, homeDirOf, kiroDirOf, opencodeDirOf, vscodeUserDirOf } from "../project/config-dir.ts";
import { hostText } from "../ops/host-text.ts";

const SETTINGS_DIR = ".claude"; // claude-code project settings dir (user-deny.ts CLAUDE_DIR)
const LOCAL_SETTINGS = "settings.local.json";
const KIRO_SETTINGS_DIR = "settings";
const KIRO_CLI_FILE = "cli.json"; // Kiro CLI's own settings file under <kiro dir>/settings
const ZCODE_CLI_DIR = "cli";
const CONTEXT_MODE_KEY = "contextMode";
const EXCLUDE_KEY = "excludeTools";

/** The settings files an agent's excludeTools list is read from, project first, then user (union: order
 *  only decides duplicates, which the reader drops). Pi and OMP are absent on purpose: their entry reads
 *  the host's effective settings itself (D-R54-PI-META-1, D-OMP-FILTER-1), layers no file read reproduces. */
function excludeFiles(projectDir: string, agent: AgentId, env: NodeJS.ProcessEnv): string[] {
  const home = homeDirOf(env);
  if (home === null) return [];
  switch (agent) {
    case "claude-code": return [
      join(projectDir, SETTINGS_DIR, SETTINGS_FILE), join(projectDir, SETTINGS_DIR, LOCAL_SETTINGS),
      join(claudeDirOf(env, home), SETTINGS_FILE),
    ];
    case "gemini": return [join(projectDir, ...AGENT_HOME_DIR.gemini, SETTINGS_FILE), join(geminiDirOf(env, home), SETTINGS_FILE)];
    case "qwen": return [join(projectDir, ...AGENT_HOME_DIR.qwen, SETTINGS_FILE), join(home, ...AGENT_HOME_DIR.qwen, SETTINGS_FILE)];
    case "copilot-cli": return [join(copilotDirOf(env, home), SETTINGS_FILE)];
    case "zcode": return [join(home, ...AGENT_HOME_DIR.zcode, ZCODE_CLI_DIR, CONFIG_JSON_FILE)];
    case "codex": return [join(codexDirOf(env, home), CONFIG_TOML_FILE)];
    case "vscode": return [join(projectDir, ...AGENT_HOME_DIR.vscode, VSCODE_SETTINGS_FILE), join(vscodeUserDirOf(env, home), VSCODE_SETTINGS_FILE)];
    case "kiro": return [join(kiroDirOf(env, home), KIRO_SETTINGS_DIR, KIRO_CLI_FILE)];
    case "opencode": return [
      ...OPENCODE_CONFIG_FILES.map((f) => join(projectDir, f)),
      ...OPENCODE_CONFIG_FILES.map((f) => join(opencodeDirOf(env, home), f)),
    ];
    default: return []; // pi, omp: the entry path above
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function listOf(settings: unknown): string[] {
  const list = isObject(settings) ? (isObject(settings[CONTEXT_MODE_KEY]) ? settings[CONTEXT_MODE_KEY][EXCLUDE_KEY] : undefined) : undefined;
  return Array.isArray(list) ? list.filter((n): n is string => typeof n === "string") : [];
}

/** Blank // and block comments with spaces (string-aware), then drop trailing commas, so a JSONC settings
 *  file (VS Code, OpenCode) parses with JSON.parse. Same rule as ops/host-config stripJsonComments. */
function jsoncToJson(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "\"") {
      let j = i + 1;
      while (j < text.length && text[j] !== "\"") { j += 1; if (text[j - 1] === "\\") j += 1; }
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") { out += " "; i += 1; }
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + "/*".length);
      const stop = end < 0 ? text.length : end + "*/".length;
      for (; i < stop; i += 1) out += text[i] === "\n" ? "\n" : " ";
    } else {
      out += c;
      i += 1;
    }
  }
  // Trailing commas: a comma whose next non-space char closes an object or array, outside strings.
  let clean = "";
  let k = 0;
  while (k < out.length) {
    const c = out[k];
    if (c === "\"") {
      let j = k + 1;
      while (j < out.length && out[j] !== "\"") { j += 1; if (out[j - 1] === "\\") j += 1; }
      clean += out.slice(k, j + 1);
      k = j + 1;
      continue;
    }
    if (c === ",") {
      let j = k + 1;
      while (j < out.length && " \t\r\n".includes(out[j])) j += 1;
      if (out[j] === "}" || out[j] === "]") { k += 1; continue; }
    }
    clean += c;
    k += 1;
  }
  return clean;
}

function readJsonList(file: string): string[] {
  let text: string;
  try {
    text = hostText(readFileSync(file, "utf8"));
  } catch {
    return []; // absent or unreadable: skipped, never an error (a hook never errors, D-HNE-GUARD-1)
  }
  try {
    return listOf(JSON.parse(jsoncToJson(text)));
  } catch {
    return [];
  }
}

/** Codex keeps its config in TOML: the excludeTools array of the [contextMode] table only. A hand scan of
 *  that one table (the value may span lines); any other table's key of the same name is not ours. */
function readTomlList(file: string): string[] {
  let text: string;
  try {
    text = hostText(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const lines = text.split("\n");
  let inTable = false;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at].trim();
    if (line.startsWith("[")) { inTable = line === "[" + CONTEXT_MODE_KEY + "]"; continue; }
    if (!inTable) continue;
    const eq = line.indexOf("=");
    if (eq < 0 || line.slice(0, eq).trim() !== EXCLUDE_KEY) continue;
    let rest = line.slice(eq + 1).trim();
    while (!rest.includes("]") && at + 1 < lines.length) { at += 1; rest += "\n" + lines[at]; }
    const open = rest.indexOf("[");
    const close = rest.indexOf("]", open);
    if (open < 0 || close < 0) return [];
    const out: string[] = [];
    let i = open + 1;
    while (i < close) {
      const q = rest[i];
      if (q === "\"" || q === "'") {
        let j = i + 1;
        let value = "";
        while (j < close && rest[j] !== q) { if (q === "\"" && rest[j] === "\\" && j + 1 < close) { value += rest[j + 1]; j += 1; } else { value += rest[j]; } j += 1; }
        out.push(value);
        i = j + 1;
      } else {
        i += 1;
      }
    }
    return out;
  }
  return [];
}

/**
 * D-B1-EXCLUDE-1: the agent's contextMode.excludeTools names, project settings first, then user, deduped.
 * [] when no settings file names any (or the agent is pi/omp, whose entry reads its own settings).
 */
export function readExcludeTools(projectDir: string, agent: AgentId, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const file of excludeFiles(projectDir, agent, env)) {
    const list = file.endsWith(CONFIG_TOML_FILE) ? readTomlList(file) : readJsonList(file);
    for (const name of list) if (!out.includes(name)) out.push(name);
  }
  return out;
}
