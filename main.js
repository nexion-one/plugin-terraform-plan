// Terraform Plan — visualizes `terraform plan` / `tofu plan` output.
//
// Pipeline:
//   1. Run the plan in a floating terminal, saving to a binary plan file.
//   2. `<bin> show -json <planfile>` → parsable JSON.
//   3. `<bin> graph -type=plan -plan=<planfile>` → dependency DOT.
//   4. Two outputs:
//      - Rich markdown in the sidebar panel (summary + modules + diffs).
//      - Excalidraw scene with the architecture colored by action, opened
//        either in a floating dialog (`nexion.canvas.showDialog`) or as a
//        canvas tab fallback.

var PANEL_ID = "terraform.plan.panel";
var lastSummary = null;      // cached markdown for the sidebar (summary)
var lastDetail = null;       // cached detailed markdown (on demand)
var lastScenePath = null;    // cached .excalidraw path for "reopen diagram"
var lastParsed = null;       // cached plan JSON
var activePoll = null;       // active interval id for auto-analyze polling

// ─────────────────────────────────────────────────────────────────────────────
// Binary resolution
//
// GUI apps on macOS don't inherit the shell PATH, so `process.which()` often
// misses tools installed via Homebrew / tfenv / asdf / MacPorts.

var COMMON_PATHS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/opt/local/bin",
  "/usr/bin"
];

function homeDir() {
  var r = nexion.process.spawn("sh", ["-c", "printf %s \"$HOME\""]);
  return (r && r.stdout) ? r.stdout.trim() : null;
}

function findBinary(name) {
  var p = nexion.process.which(name);
  if (p) return p;

  var candidates = COMMON_PATHS.slice();
  var home = homeDir();
  if (home) {
    candidates.push(home + "/.tfenv/bin");
    candidates.push(home + "/.asdf/shims");
    candidates.push(home + "/.local/bin");
    candidates.push(home + "/bin");
  }
  for (var i = 0; i < candidates.length; i++) {
    var full = candidates[i] + "/" + name;
    var r = nexion.process.spawn("test", ["-x", full]);
    if (r && r.exitCode === 0) return full;
  }

  var shells = ["/bin/zsh", "/bin/bash"];
  for (var j = 0; j < shells.length; j++) {
    var sr = nexion.process.spawn(shells[j], ["-l", "-c", "command -v " + name]);
    if (sr && sr.exitCode === 0 && sr.stdout.trim()) return sr.stdout.trim();
  }
  return null;
}

function resolveBinary() {
  var pref = nexion.settings.get("binary") || "auto";
  if (pref === "terraform" || pref === "tofu") return findBinary(pref);
  return findBinary("tofu") || findBinary("terraform");
}

function planFilePath() {
  var raw = nexion.settings.get("planFile") || ".nexion.tfplan";
  return expandEnv(raw);
}

var _envCache = null;
function getEnv() {
  if (_envCache) return _envCache;
  var env = {};

  // 1. Login shell env (base layer).
  var r = nexion.process.spawn("/bin/zsh", ["-l", "-c", "env"]);
  if (r && r.exitCode === 0) {
    r.stdout.split("\n").forEach(function (line) {
      var i = line.indexOf("=");
      if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
    });
  }

  // 2. Project-root dotenv files override the shell — local config wins.
  //    Later files override earlier ones (standard dotenv precedence).
  ["/.env", "/.env.local"].forEach(function (rel) {
    var path = rel.slice(1); // nexion.fs paths are project-relative
    if (!nexion.fs.exists(path)) return;
    try {
      var content = String(nexion.fs.readFile(path) || "");
      parseDotenv(content, env);
    } catch (e) { /* ignore unreadable dotenv */ }
  });

  _envCache = env;
  return env;
}

function parseDotenv(text, into) {
  text.split(/\r?\n/).forEach(function (line) {
    var s = line.replace(/^\s+|\s+$/g, "");
    if (!s || s.charAt(0) === "#") return;
    s = s.replace(/^export\s+/, "");
    var eq = s.indexOf("=");
    if (eq <= 0) return;
    var key = s.slice(0, eq).replace(/\s+$/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return;
    var val = s.slice(eq + 1).replace(/^\s+/, "");
    // Strip a trailing inline comment on unquoted values only.
    if (val.charAt(0) !== '"' && val.charAt(0) !== "'") {
      var hash = val.indexOf(" #");
      if (hash >= 0) val = val.slice(0, hash).replace(/\s+$/, "");
    }
    // Unwrap matching single or double quotes.
    if (val.length >= 2) {
      var first = val.charAt(0), last = val.charAt(val.length - 1);
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        val = val.slice(1, -1);
        if (first === '"') val = val.replace(/\\n/g, "\n").replace(/\\"/g, '"');
      }
    }
    into[key] = val;
  });
}

function expandEnv(s) {
  if (!s) return s;
  var env = getEnv();
  return String(s)
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, function (_, k) { return env[k] != null ? env[k] : ""; })
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, function (m, k) { return env[k] != null ? env[k] : m; });
}

function projectRoot() {
  // Resolve current working directory: process.spawn() runs in the project
  // root, so `pwd` is a cheap, robust way to get it without relying on a
  // specific API.
  var r = nexion.process.spawn("sh", ["-c", "pwd"]);
  return (r && r.stdout) ? r.stdout.trim() : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Plan execution

function expandPlanFile(cmd, plan) {
  return String(cmd)
    .replace(/\$\{PLAN_FILE\}/g, plan)
    .replace(/\$PLAN_FILE\b/g, plan);
}

function planCommandTemplate() {
  var raw = String(nexion.settings.get("planCommand") || "").trim();
  // Mirrors the manifest preferences default so the plugin still works if the
  // user has never opened the preferences sheet (settings store empty).
  return raw || "terraform plan -out=${PLAN_FILE} -no-color";
}

function buildPlanCommand(plan) {
  return expandEnv(expandPlanFile(planCommandTemplate(), plan));
}

function runPlan() {
  var plan = planFilePath();
  var cmd = buildPlanCommand(plan);
  var first = (planCommandTemplate().trim().split(/\s+/)[0] || "terraform");
  var title = basename(first) + " plan";

  // Sentinel-based auto-analyze: the floating terminal writes the exit code
  // to <plan>.done on completion; we poll and chain into analyze+canvas so
  // the user has a single-action pipeline.
  var sentinel = plan + ".done";
  nexion.process.spawn("rm", ["-f", sentinel]);
  nexion.ui.updateSidebarPanel(PANEL_ID, buildPanelStatus("running", cmd));

  var wrapped = cmd +
    '; __tf_rc=$?; printf "%s" "$__tf_rc" > ' + shellQuote(sentinel) +
    '; echo ""; if [ $__tf_rc -eq 0 ]; then echo "✔ plan complete — auto-analysis in progress."; else echo "✘ plan failed (exit $__tf_rc)."; fi' +
    '; sleep 1';
  nexion.terminal.runInFloatingWindow(wrapped, { title: title, width: 900, height: 560 });

  if (activePoll) { clearInterval(activePoll); activePoll = null; }
  var attempts = 0;
  var maxAttempts = 600; // ~15 minutes at 1.5s intervals
  activePoll = setInterval(function () {
    attempts++;
    if (attempts > maxAttempts) {
      clearInterval(activePoll); activePoll = null;
      nexion.ui.updateSidebarPanel(PANEL_ID, buildPanelStatus("timeout", cmd));
      return;
    }
    if (!nexion.fs.exists(sentinel)) return;
    clearInterval(activePoll); activePoll = null;

    var status = "0";
    try { status = String(nexion.fs.readFile(sentinel) || "0").trim(); } catch (e) {}
    nexion.process.spawn("rm", ["-f", sentinel]);

    if (status !== "0") {
      nexion.ui.updateSidebarPanel(PANEL_ID, buildPanelStatus("failed", cmd, status));
      return;
    }
    analyzeLastPlan();
  }, 1500);
}

function buildPanelStatus(state, cmd, code) {
  if (state === "running") {
    return "# Terraform Plan\n\n⏳ **Plan running** in a floating window…\n\n" +
           "```\n" + truncate(cmd, 200) + "\n```\n\n" +
           "When it finishes the panel updates automatically and the canvas opens.\n";
  }
  if (state === "failed") {
    return "# Terraform Plan\n\n❌ **Plan failed** (exit " + code + ").\n\n" +
           "```\n" + truncate(cmd, 200) + "\n```\n";
  }
  if (state === "timeout") {
    return "# Terraform Plan\n\n⌛ Timed out waiting for the plan. If the window is still open, retry with *Terraform: Analyze Last Plan File*.\n";
  }
  return "";
}

function basename(p) {
  if (!p) return "";
  var i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

function shellQuote(s) {
  if (/^[A-Za-z0-9._\-=\/]+$/.test(s)) return s;
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

// ─────────────────────────────────────────────────────────────────────────────
// Plan analysis

function analyzeLastPlan() {
  var plan = planFilePath();
  if (!nexion.fs.exists(plan)) {
    nexion.notifications.showWarning(
      "Plan file `" + plan + "` not found.\n\nRun *Terraform: Run Plan* first."
    );
    return;
  }

  var customShow = String(nexion.settings.get("showCommand") || "").trim();
  var res, label;

  if (customShow) {
    var shellCmd = expandEnv(expandPlanFile(customShow, plan));
    res = nexion.process.spawn("sh", ["-c", shellCmd]);
    label = customShow.split(/\s+/)[0] + " show -json";
  } else {
    var bin = resolveBinary();
    if (!bin) {
      nexion.notifications.showError(
        "No `terraform` or `tofu` binary found.\n\nSet `showCommand` in settings if you use a wrapper."
      );
      return;
    }
    res = nexion.process.spawn(bin, ["show", "-json", plan]);
    label = basename(bin) + " show -json";
  }

  if (!res || res.exitCode !== 0) {
    nexion.notifications.showError(
      "`" + label + "` failed" + (res ? " (exit " + res.exitCode + ")" : "") + ".\n\n```\n" +
      truncate((res && (res.stderr || res.stdout)) || "", 1200) + "\n```"
    );
    return;
  }

  var parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (e) {
    nexion.notifications.showError("Unparsable JSON: " + e.message);
    return;
  }

  lastParsed = parsed;
  var edges = loadGraphEdges(plan);
  var sidebar = buildSidebar(parsed, label.replace(/\s+show.*/, ""));
  lastSummary = sidebar;
  lastDetail = buildDetail(parsed);
  nexion.ui.updateSidebarPanel(PANEL_ID, sidebar);

  if (nexion.settings.get("openCanvas") !== false) {
    try { openArchitectureCanvas(parsed, edges); }
    catch (e) {
      nexion.ui.updateSidebarPanel(PANEL_ID, sidebar + "\n\n---\n\n*⚠️ Canvas not opened: " + e.message + "*");
    }
  }
}

// `terraform graph -type=plan -plan=<file>` emits DOT with dependency edges.
// We extract edges between nodes that map to resource addresses, so we can
// draw them as arrows on the canvas.
function loadGraphEdges(planFile) {
  var bin = resolveBinary();
  if (!bin) return [];
  var r = nexion.process.spawn(bin, ["graph", "-type=plan", "-plan=" + planFile]);
  if (!r || r.exitCode !== 0 || !r.stdout) return [];
  return parseDotEdges(r.stdout);
}

function parseDotEdges(dot) {
  var edges = [];
  var re = /"([^"]+)"\s*->\s*"([^"]+)"/g;
  var m;
  while ((m = re.exec(dot)) !== null) {
    var a = dotNodeToAddress(m[1]);
    var b = dotNodeToAddress(m[2]);
    if (a && b && a !== b) edges.push([a, b]);
  }
  return edges;
}

function dotNodeToAddress(raw) {
  if (!raw) return null;
  var s = raw.replace(/^\[[^\]]+\]\s*/, "");      // strip "[root] "
  s = s.replace(/\s*\([^)]+\)\s*$/, "");            // strip " (expand)" suffix
  if (/^provider\[/.test(s)) return null;
  if (/^var\./.test(s) || /^local\./.test(s) || /^output\./.test(s)) return null;
  if (s.indexOf(" ") >= 0) return null;
  return s;
}

function showLastDetails() {
  // Triggered from the palette: writes the extended detail into the sidebar
  // panel (no floating dialog — the panel is the right home for long text).
  if (!lastDetail) {
    nexion.ui.updateSidebarPanel(PANEL_ID,
      "# Terraform Plan\n\nNo plan analyzed in this session. Run *Terraform: Run Plan (visual)*.\n");
    return;
  }
  nexion.ui.updateSidebarPanel(PANEL_ID, lastDetail);
}

function reopenCanvas() {
  if (!lastScenePath || !nexion.fs.exists(lastScenePath)) {
    nexion.ui.updateSidebarPanel(PANEL_ID,
      "# Terraform Plan\n\nNo diagram has been generated. Run *Terraform: Run Plan (visual)* first.\n");
    return;
  }
  var mode = nexion.settings.get("canvasMode") || "dialog";
  if (mode !== "tab") {
    try {
      var json = nexion.fs.readFile(lastScenePath);
      if (json && showCanvasDialog(json)) return;
    } catch (e) {}
  }
  openCanvasFile(lastScenePath);
}

// ─────────────────────────────────────────────────────────────────────────────
// Report builder — reads the JSON schema from `terraform show -json`
//
// Action semantics (from HashiCorp docs):
//   ["no-op"]              → noop
//   ["create"]             → create
//   ["read"]               → data source refresh
//   ["update"]             → in-place update
//   ["delete"]             → destroy
//   ["delete","create"]    → replace (destroy-then-create)
//   ["create","delete"]    → replace (create-then-destroy)

function classify(actions) {
  if (!actions || !actions.length) return "noop";
  var a = actions.join(",");
  if (a === "no-op") return "noop";
  if (a === "create") return "create";
  if (a === "update") return "update";
  if (a === "delete") return "delete";
  if (a === "read") return "read";
  if (a === "delete,create" || a === "create,delete") return "replace";
  return "other";
}

var ICONS = {
  create:  "🟢", update:  "🟡", delete:  "🔴",
  replace: "🟠", read:    "🔵", noop:    "⚪", other:   "⚫"
};

var LABELS = {
  create:  "create", update:  "update", delete:  "destroy",
  replace: "replace", read: "read", noop: "no-op", other: "other"
};

// Excalidraw palette (readable in both light and dark themes).
var COLORS = {
  create:  { bg: "#b2f2bb", stroke: "#2f9e44" },
  update:  { bg: "#fff3bf", stroke: "#f08c00" },
  delete:  { bg: "#ffc9c9", stroke: "#c92a2a" },
  replace: { bg: "#ffd8a8", stroke: "#d9480f" },
  read:    { bg: "#a5d8ff", stroke: "#1971c2" },
  noop:    { bg: "#f1f3f5", stroke: "#868e96" },
  other:   { bg: "#e9ecef", stroke: "#495057" }
};

// The sidebar uses a **per-module** (tree-like) view because that's how
// engineers reason about Terraform changes: "what's changing in this module?".
// The per-action summary (create/update/…) stays at the top as chips.
function buildSidebar(plan, bin) {
  var changes = plan.resource_changes || [];
  var counts = countActions(changes);
  var totalActionable = counts.create + counts.update + counts.delete + counts.replace;

  var out = "# Terraform Plan\n\n";
  out += "`" + bin + "`  ·  **" + totalActionable + "** changes  ·  no-op: " + counts.noop + "\n\n";
  out += actionChipsLine(counts) + "\n\n";

  if (totalActionable === 0) {
    out += "> ✅ **Infrastructure in sync**: no changes to apply.\n";
    return out;
  }

  var modules = groupByModule(changes);
  out += "## Modules\n\n";
  modules.forEach(function (mod) {
    if (!mod.actionable) return;
    out += moduleSection(mod);
  });

  out += "\n---\n\n*Open the canvas with* **Terraform: Show Architecture Canvas** *· full detail with* **Terraform: Show Last Plan Details**.\n";
  return out;
}

// "Detail" view: same per-module hierarchy but with expanded attribute diffs.
function buildDetail(plan) {
  var changes = plan.resource_changes || [];
  var counts = countActions(changes);
  var totalActionable = counts.create + counts.update + counts.delete + counts.replace;

  var out = "# Terraform Plan — Detail\n\n";
  out += actionChipsLine(counts) + "  ·  total: **" + totalActionable + "**\n\n";
  if (totalActionable === 0) { out += "*No changes.*\n"; return out; }

  var modules = groupByModule(changes);
  modules.forEach(function (mod) {
    if (!mod.actionable) return;
    out += "## 📦 " + humanModuleLabel(mod.address) + "  (" + mod.actionable + ")\n\n";
    mod.resources.forEach(function (rc) {
      var kind = classify(rc.change && rc.change.actions);
      if (kind === "noop") return;
      out += "**" + ICONS[kind] + " " + LABELS[kind].toUpperCase() + "** · `" + rc.address + "`\n\n";
      if (kind === "update" || kind === "replace") {
        var diffs = diffAttributes(rc.change);
        if (diffs.length) {
          diffs.slice(0, 20).forEach(function (d) { out += "- " + d + "\n"; });
          if (diffs.length > 20) out += "- *… and " + (diffs.length - 20) + " more attributes*\n";
          out += "\n";
        }
      }
    });
  });
  return out;
}

function countActions(changes) {
  var c = { create: 0, update: 0, delete: 0, replace: 0, read: 0, noop: 0, other: 0 };
  changes.forEach(function (rc) {
    var k = classify(rc.change && rc.change.actions);
    c[k] = (c[k] || 0) + 1;
  });
  return c;
}

function actionChipsLine(counts) {
  var parts = [];
  ["create","update","replace","delete","read"].forEach(function (k) {
    if (counts[k] > 0) parts.push(ICONS[k] + " **" + counts[k] + "** " + LABELS[k]);
  });
  if (!parts.length) parts.push("⚪ no changes");
  return parts.join("  ·  ");
}

// Group resources by `module_address`. Sort with root on top, then alpha.
// Returns objects with per-action counts for each module.
function groupByModule(changes) {
  var map = {};
  var order = [];
  changes.forEach(function (rc) {
    var addr = rc.module_address || "";
    if (map[addr] == null) { map[addr] = { address: addr, resources: [], actionable: 0, byKind: {} }; order.push(addr); }
    var kind = classify(rc.change && rc.change.actions);
    map[addr].resources.push(rc);
    if (kind !== "noop") map[addr].actionable += 1;
    map[addr].byKind[kind] = (map[addr].byKind[kind] || 0) + 1;
  });
  order.sort(function (a, b) {
    if (a === "") return -1;
    if (b === "") return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return order.map(function (a) { return map[a]; });
}

// "module.foo[0].module.bar" → "foo[0] › bar" — easier on the eye than the
// repeated `module.` prefixes. Preserves both hierarchy and index
// (count/for_each).
function humanModuleLabel(addr) {
  if (!addr) return "root";
  var s = addr.replace(/^module\./, "");
  return s.split(".module.").join(" › ");
}

function moduleSection(mod) {
  var title = "📦 " + humanModuleLabel(mod.address) + "  (" + mod.actionable + ")";
  var out = "### " + title + "\n\n";

  // Per-module chip breakdown (only actions actually present).
  var chips = [];
  ["create","update","replace","delete","read"].forEach(function (k) {
    if (mod.byKind[k] > 0) chips.push(ICONS[k] + mod.byKind[k]);
  });
  if (chips.length > 1) out += chips.join("  ") + "\n\n";

  mod.resources.forEach(function (rc) {
    var kind = classify(rc.change && rc.change.actions);
    if (kind === "noop") return;
    var friendly = shortType(rc.type);
    var nameKey = rc.name || "";
    if (rc.index !== undefined && rc.index !== null) nameKey += "[" + JSON.stringify(rc.index) + "]";
    out += "- " + ICONS[kind] + " **" + friendly + "** · `" + nameKey + "`";
    if (kind === "update" || kind === "replace") {
      var diffs = diffAttributes(rc.change);
      if (diffs.length) out += "  — *" + diffs.length + (diffs.length === 1 ? " attribute" : " attributes") + "*";
    }
    out += "\n";
  });
  out += "\n";
  return out;
}

// For update/replace, terraform-json exposes `before`/`after` with the
// normalized state. We build a flat diff over the top-level keys and show
// the before→after value. Sensitive attributes are redacted.
function diffAttributes(change) {
  if (!change) return [];
  var before = change.before || {};
  var after = change.after || {};
  var unknown = change.after_unknown || {};
  var beforeSens = change.before_sensitive || {};
  var afterSens = change.after_sensitive || {};

  var keys = {};
  Object.keys(before).forEach(function (k) { keys[k] = 1; });
  Object.keys(after).forEach(function (k) { keys[k] = 1; });
  Object.keys(unknown).forEach(function (k) { keys[k] = 1; });

  var out = [];
  Object.keys(keys).sort().forEach(function (k) {
    var b = before[k];
    var a = after[k];
    var isUnknown = unknown[k] === true;
    var sens = beforeSens[k] === true || afterSens[k] === true;

    if (!isUnknown && deepEqual(b, a)) return;

    var lhs = sens ? "*(sensitive)*" : fmtValue(b);
    var rhs = isUnknown ? "*(known after apply)*" : (sens ? "*(sensitive)*" : fmtValue(a));
    out.push("`" + k + "`: " + lhs + " → " + rhs);
  });
  return out;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return a == b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== "object") return false;
  var ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (var i = 0; i < ka.length; i++) {
    if (!deepEqual(a[ka[i]], b[ka[i]])) return false;
  }
  return true;
}

function fmtValue(v) {
  if (v === null || v === undefined) return "`null`";
  if (typeof v === "string") {
    var s = v.length > 60 ? v.slice(0, 57) + "…" : v;
    return "`\"" + s.replace(/`/g, "'") + "\"`";
  }
  if (typeof v === "number" || typeof v === "boolean") return "`" + v + "`";
  try {
    var j = JSON.stringify(v);
    if (j.length > 60) j = j.slice(0, 57) + "…";
    return "`" + j + "`";
  } catch (e) { return "`?`"; }
}

// ─────────────────────────────────────────────────────────────────────────────
// Excalidraw scene builder
//
// Layout: resource_changes are grouped by module_address. For each module we
// emit:
//   - a title (text)
//   - a grid of cards (rectangle + text) colored by action
// Modules are stacked vertically. A legend is placed at the top.

// Cards are now variable-height: the header region is fixed, but a diff
// region with one line per changed attribute extends downward so cards tell
// you *what* is changing, not just the action.
var CARD_W_MIN = 300, CARD_W_MAX = 420, CARD_GAP_X = 28, CARD_GAP_Y = 28;
var CARD_HEADER_H = 86;     // badge + type + name + address
var CARD_SEP_H = 10;        // separator above diff region
var CARD_FOOT_H = 10;       // bottom padding
var CHANGE_LINE_H = 14;
var CHANGE_MAX_LINES = 6;
var COLS = 3;
var MODULE_GAP = 72;
var PAD_X = 40, PAD_Y = 40;
var CARD_PAD = 14;

var _seedCounter = 1;
function seed() { _seedCounter = (_seedCounter + 1) % 2147483647; return _seedCounter * 1013904223 | 0; }
var _idCounter = 0;
function nextId() { _idCounter += 1; return "tf-" + _idCounter.toString(36); }

function rectElement(opts) {
  return {
    id: nextId(),
    type: "rectangle",
    x: opts.x, y: opts.y,
    width: opts.width, height: opts.height,
    angle: 0,
    strokeColor: opts.strokeColor || "#1e1e1e",
    backgroundColor: opts.backgroundColor || "transparent",
    fillStyle: opts.fillStyle || "solid",
    strokeWidth: opts.strokeWidth || 1.5,
    strokeStyle: "solid",
    roughness: 0,
    opacity: 100,
    seed: seed(),
    version: 1,
    versionNonce: seed(),
    isDeleted: false,
    groupIds: opts.groupIds || [],
    frameId: null,
    roundness: { type: 3 },
    boundElements: [],
    updated: Date.now(),
    link: null,
    locked: false
  };
}

function textElement(opts) {
  var fontSize = opts.fontSize || 16;
  var text = opts.text || "";
  var lines = text.split("\n");
  var width = opts.width || Math.max.apply(null, lines.map(function (l) { return l.length * fontSize * 0.6; })) || 100;
  var height = opts.height || (lines.length * (fontSize + 4));
  return {
    id: nextId(),
    type: "text",
    x: opts.x, y: opts.y,
    width: width, height: height,
    angle: 0,
    strokeColor: opts.strokeColor || "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 1,
    strokeStyle: "solid",
    roughness: 0,
    opacity: 100,
    seed: seed(),
    version: 1,
    versionNonce: seed(),
    isDeleted: false,
    groupIds: opts.groupIds || [],
    frameId: null,
    boundElements: [],
    updated: Date.now(),
    link: null,
    locked: false,
    text: text,
    fontSize: fontSize,
    fontFamily: opts.fontFamily || 3,
    textAlign: opts.textAlign || "left",
    verticalAlign: opts.verticalAlign || "top",
    containerId: null,
    originalText: text,
    lineHeight: 1.25,
    baseline: Math.round(fontSize * 0.9)
  };
}

function buildLegend(x, y, counts) {
  var elems = [];
  elems.push(textElement({ x: x, y: y, text: "Terraform Plan — Architecture", fontSize: 22, fontFamily: 3 }));
  var legendY = y + 34;
  var cursor = x;
  ["create","update","replace","delete","read"].forEach(function (k) {
    if (!counts[k]) return;
    var chip = rectElement({
      x: cursor, y: legendY,
      width: 18, height: 18,
      backgroundColor: COLORS[k].bg, strokeColor: COLORS[k].stroke
    });
    var label = textElement({
      x: cursor + 24, y: legendY + 1,
      text: LABELS[k] + " (" + counts[k] + ")",
      fontSize: 14
    });
    elems.push(chip); elems.push(label);
    cursor += 24 + Math.max(90, (LABELS[k].length + 6) * 9);
  });
  return elems;
}

function shortType(type) {
  // aws_s3_bucket → AWS S3 Bucket (improves readability; full address is
  // still shown below).
  if (!type) return "";
  var parts = type.split("_");
  if (parts.length < 2) return type;
  var provider = parts[0].toUpperCase();
  var rest = parts.slice(1).map(function (p) { return p.charAt(0).toUpperCase() + p.slice(1); }).join(" ");
  return provider + " " + rest;
}

// Naïve word-wrap: breaks on spaces / dots / underscores to fit a maximum
// width (in characters). For snake_case identifiers and dotted Terraform
// addresses this preserves readability without mid-word cuts.
function wrapText(text, maxChars, maxLines) {
  text = String(text || "");
  if (!text) return [""];
  var out = [];
  var cur = "";
  var tokens = text.split(/([._\- \/\[\]])/);
  for (var i = 0; i < tokens.length; i++) {
    var t = tokens[i];
    if (!t) continue;
    if ((cur + t).length > maxChars) {
      if (cur) out.push(cur);
      if (t.length > maxChars) {
        // Token is longer than the limit: hard split
        while (t.length > maxChars) { out.push(t.slice(0, maxChars)); t = t.slice(maxChars); }
        cur = t;
      } else {
        cur = t.replace(/^[._\- \/]/, "");
      }
    } else {
      cur += t;
    }
    if (out.length >= maxLines) break;
  }
  if (cur && out.length < maxLines) out.push(cur);
  if (out.length > maxLines) {
    out = out.slice(0, maxLines);
    var last = out[maxLines - 1];
    out[maxLines - 1] = last.slice(0, Math.max(0, maxChars - 1)) + "…";
  }
  return out;
}

// Compute the optimal card width from content, clamped between CARD_W_MIN and
// CARD_W_MAX. Also used for the per-module column layout.
function computeCardWidth(rc) {
  var type = shortType(rc.type);
  var name = rc.name || "";
  var longest = Math.max(type.length, name.length);
  // Diff lines can be wider than name/type — factor them into the width too.
  var lines = rc._changeLines || [];
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].length > longest) longest = lines[i].length;
  }
  // ~9px per character at fontSize 16 + padding. Clamped.
  var w = longest * 8 + CARD_PAD * 2 + 8;
  if (w < CARD_W_MIN) w = CARD_W_MIN;
  if (w > CARD_W_MAX) w = CARD_W_MAX;
  return w;
}

function computeCardHeight(rc) {
  var lines = (rc._changeLines || []).length;
  if (!lines) return CARD_HEADER_H + CARD_FOOT_H;
  return CARD_HEADER_H + CARD_SEP_H + lines * CHANGE_LINE_H + CARD_FOOT_H;
}

// ─────────────────────────────────────────────────────────────────────────────
// Attribute-level diff: turns `change.before` / `change.after` into short
// human-readable lines per card.

function isScalar(v) {
  return v == null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function formatValue(v) {
  if (v === null || v === undefined) return "∅";
  if (typeof v === "string") {
    if (!v) return '""';
    if (v.length > 24) return '"' + v.slice(0, 23) + '…"';
    return '"' + v + '"';
  }
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return "[" + v.length + "]";
  if (typeof v === "object") {
    var keys = Object.keys(v);
    return "{" + keys.length + "}";
  }
  return String(v);
}

function keyPriority(k) {
  // Identifying / load-bearing fields float to the top of the diff.
  var order = { name: 0, id: 1, identifier: 1, arn: 2, region: 3, zone: 3,
                bucket: 3, domain: 4, engine: 4, image: 5, instance_type: 5,
                cidr_block: 6, tags: 90, tags_all: 91 };
  return order[k] != null ? order[k] : 50;
}

function pathIsReplace(key, replacePaths) {
  if (!replacePaths || !replacePaths.length) return false;
  for (var i = 0; i < replacePaths.length; i++) {
    var p = replacePaths[i];
    if (Array.isArray(p) && p.length && p[0] === key) return true;
  }
  return false;
}

function attrLines(rc, maxChars, maxLines) {
  var change = rc.change || {};
  var kind = classify(change.actions);
  var before = change.before || {};
  var after = change.after || {};
  var unknown = change.after_unknown || {};
  var replacePaths = change.replace_paths || [];
  var out = [];
  var truncate = function (s) {
    return s.length > maxChars ? s.slice(0, maxChars - 1) + "…" : s;
  };
  var push = function (s) {
    if (out.length < maxLines) out.push(truncate(s));
  };

  if (kind === "create") {
    var keys = Object.keys(after).filter(function (k) { return after[k] != null || unknown[k]; });
    keys.sort(function (a, b) { return keyPriority(a) - keyPriority(b); });
    for (var i = 0; i < keys.length && out.length < maxLines; i++) {
      var k = keys[i];
      if (unknown[k] === true) push("+ " + k + ": (known after apply)");
      else if (isScalar(after[k])) push("+ " + k + ": " + formatValue(after[k]));
    }
    if (!out.length) push("+ (new resource)");
    return out;
  }

  if (kind === "delete") {
    var dk = Object.keys(before).filter(function (k) { return isScalar(before[k]) && before[k] != null; });
    dk.sort(function (a, b) { return keyPriority(a) - keyPriority(b); });
    for (var j = 0; j < dk.length && out.length < maxLines; j++) {
      push("− " + dk[j] + ": " + formatValue(before[dk[j]]));
    }
    if (!out.length) push("− (destroyed)");
    return out;
  }

  if (kind === "update" || kind === "replace") {
    var seen = {};
    [before, after, unknown].forEach(function (obj) {
      Object.keys(obj).forEach(function (k) { seen[k] = true; });
    });
    var diffs = [];
    Object.keys(seen).forEach(function (k) {
      var bv = before[k], av = after[k];
      var isUnk = unknown[k] === true;
      if (!isUnk && JSON.stringify(bv) === JSON.stringify(av)) return;
      diffs.push({ key: k, before: bv, after: av, unknown: isUnk,
                   forcesReplace: pathIsReplace(k, replacePaths) });
    });
    diffs.sort(function (a, b) {
      if (a.forcesReplace !== b.forcesReplace) return a.forcesReplace ? -1 : 1;
      var pa = keyPriority(a.key), pb = keyPriority(b.key);
      if (pa !== pb) return pa - pb;
      return a.key < b.key ? -1 : 1;
    });
    for (var q = 0; q < diffs.length && out.length < maxLines; q++) {
      var d = diffs[q];
      var prefix = d.forcesReplace ? "↻ " : "~ ";
      var rhs;
      if (d.unknown) rhs = formatValue(d.before) + " → (known after apply)";
      else if (isScalar(d.before) && isScalar(d.after)) rhs = formatValue(d.before) + " → " + formatValue(d.after);
      else rhs = "(modified)";
      push(prefix + d.key + ": " + rhs);
    }
    if (diffs.length > out.length && out.length) {
      var more = diffs.length - out.length;
      var last = out[out.length - 1];
      var trailer = " …+" + more + " more";
      out[out.length - 1] = (last.length + trailer.length <= maxChars)
        ? last + trailer
        : last.slice(0, Math.max(0, maxChars - trailer.length)) + trailer;
    }
    return out;
  }

  return out;
}

function buildModuleCard(rc, x, y, w, h, groupId) {
  var kind = classify(rc.change && rc.change.actions);
  var col = COLORS[kind] || COLORS.other;
  var elems = [];

  elems.push(rectElement({
    x: x, y: y, width: w, height: h,
    backgroundColor: col.bg, strokeColor: col.stroke, strokeWidth: 2,
    groupIds: [groupId]
  }));

  var innerW = w - CARD_PAD * 2;
  var charsFor = function (fontSize) { return Math.floor(innerW / (fontSize * 0.55)); };

  // Action badge (small uppercase, top-left)
  elems.push(textElement({
    x: x + CARD_PAD, y: y + 10,
    text: LABELS[kind].toUpperCase(),
    fontSize: 11, strokeColor: col.stroke, groupIds: [groupId],
    width: innerW
  }));

  // Friendly type
  var typeLines = wrapText(shortType(rc.type), charsFor(16), 1);
  elems.push(textElement({
    x: x + CARD_PAD, y: y + 28,
    text: typeLines.join("\n"),
    fontSize: 16, fontFamily: 3, groupIds: [groupId],
    width: innerW
  }));

  // Name (single line; address follows)
  var nameLines = wrapText(rc.name || "", charsFor(13), 1);
  elems.push(textElement({
    x: x + CARD_PAD, y: y + 50,
    text: nameLines.join("\n"),
    fontSize: 13, fontFamily: 2, groupIds: [groupId],
    width: innerW
  }));

  // Address (one line, head-visible truncation)
  var addr = rc.address || "";
  var addrLine = wrapText(addr, charsFor(11), 1)[0] || "";
  elems.push(textElement({
    x: x + CARD_PAD, y: y + 68,
    text: addrLine,
    fontSize: 11, strokeColor: "#495057", groupIds: [groupId],
    width: innerW
  }));

  // Diff region: separator + per-attribute lines.
  var lines = rc._changeLines || [];
  if (lines.length) {
    var sepY = y + CARD_HEADER_H;
    elems.push(rectElement({
      x: x + CARD_PAD, y: sepY,
      width: innerW, height: 1,
      backgroundColor: col.stroke, strokeColor: col.stroke,
      fillStyle: "solid", strokeWidth: 0.5,
      groupIds: [groupId]
    }));
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      // Color-code the marker: replace ↻ matches the action color; keeps
      // low-ink feel while making the trigger-lines pop.
      var color = "#212529";
      if (line.charAt(0) === "↻") color = COLORS.replace.stroke;
      else if (line.charAt(0) === "+") color = COLORS.create.stroke;
      else if (line.charAt(0) === "−") color = COLORS.delete.stroke;
      else if (line.charAt(0) === "~") color = COLORS.update.stroke;
      elems.push(textElement({
        x: x + CARD_PAD,
        y: sepY + CARD_SEP_H + i * CHANGE_LINE_H - 6,
        text: line,
        fontSize: 11, fontFamily: 3,
        strokeColor: color, groupIds: [groupId],
        width: innerW
      }));
    }
  }
  return elems;
}

function buildScene(plan, edges) {
  _idCounter = 0;
  _seedCounter = 1;

  var changes = (plan.resource_changes || []).filter(function (rc) {
    return classify(rc.change && rc.change.actions) !== "noop";
  });

  var byModule = {};
  var moduleOrder = [];
  changes.forEach(function (rc) {
    var mod = rc.module_address || "";
    if (byModule[mod] == null) { byModule[mod] = []; moduleOrder.push(mod); }
    byModule[mod].push(rc);
  });

  var counts = { create: 0, update: 0, delete: 0, replace: 0, read: 0 };
  changes.forEach(function (rc) {
    var k = classify(rc.change && rc.change.actions);
    if (counts[k] != null) counts[k] += 1;
  });

  var elements = [];
  var cursorY = PAD_Y;
  var cardById = {};       // address → {x, y, w, h, elementId}

  elements = elements.concat(buildLegend(PAD_X, cursorY, counts));
  cursorY += 80;

  if (!changes.length) {
    elements.push(textElement({
      x: PAD_X, y: cursorY,
      text: "No changes — infrastructure in sync.",
      fontSize: 18, strokeColor: "#868e96"
    }));
  }

  moduleOrder.forEach(function (mod) {
    var resources = byModule[mod];

    // First pass: compute per-card width so we can pick a uniform column width,
    // then precompute change lines at that width so they fit.
    var cardW = CARD_W_MIN;
    resources.forEach(function (rc) {
      var w = computeCardWidth(rc);
      if (w > cardW) cardW = w;
    });
    var innerW = cardW - CARD_PAD * 2;
    var maxCharsDiff = Math.max(20, Math.floor(innerW / (11 * 0.55)));
    resources.forEach(function (rc) {
      rc._changeLines = attrLines(rc, maxCharsDiff, CHANGE_MAX_LINES);
    });
    // Diff lines may widen cards — recompute width now that lines exist.
    resources.forEach(function (rc) {
      var w = computeCardWidth(rc);
      if (w > cardW) cardW = w;
    });

    // Per-row max height so cards align nicely within each row.
    var nRows = Math.ceil(resources.length / COLS);
    var rowHeights = [];
    for (var r = 0; r < nRows; r++) {
      var rh = 0;
      for (var c = 0; c < COLS; c++) {
        var idx = r * COLS + c;
        if (idx >= resources.length) break;
        var h = computeCardHeight(resources[idx]);
        if (h > rh) rh = h;
      }
      rowHeights.push(rh);
    }
    var groupW = COLS * cardW + (COLS - 1) * CARD_GAP_X;
    var groupH = rowHeights.reduce(function (s, h) { return s + h; }, 0)
               + Math.max(0, rowHeights.length - 1) * CARD_GAP_Y;

    var frameX = PAD_X - 16;
    var frameY = cursorY - 8;
    var frameW = groupW + 32;
    var frameH = groupH + 60;
    elements.push(rectElement({
      x: frameX, y: frameY,
      width: frameW, height: frameH,
      backgroundColor: "#f8f9fa", strokeColor: "#adb5bd", strokeWidth: 1
    }));
    elements.push(textElement({
      x: PAD_X, y: cursorY,
      text: "📦 " + humanModuleLabel(mod) + "  (" + resources.length + ")",
      fontSize: 15, fontFamily: 2, strokeColor: "#343a40"
    }));

    var gridTop = cursorY + 36;
    var rowY = gridTop;
    for (var rr = 0; rr < rowHeights.length; rr++) {
      for (var cc = 0; cc < COLS; cc++) {
        var i2 = rr * COLS + cc;
        if (i2 >= resources.length) break;
        var rc = resources[i2];
        var x = PAD_X + cc * (cardW + CARD_GAP_X);
        var rowH = rowHeights[rr];
        var groupId = "g-" + _idCounter.toString(36) + "-" + i2;
        var cardElems = buildModuleCard(rc, x, rowY, cardW, rowH, groupId);
        var rect = cardElems[0];
        cardById[rc.address] = {
          id: rect.id,
          cx: x + cardW / 2, cy: rowY + rowH / 2,
          x: x, y: rowY, w: cardW, h: rowH
        };
        elements = elements.concat(cardElems);
      }
      rowY += rowHeights[rr] + CARD_GAP_Y;
    }

    cursorY += frameH + MODULE_GAP;
  });

  // Dependency edges from `terraform graph -plan`. We keep only pairs where
  // both endpoints live in the scene; otherwise the canvas fills up with
  // arrows that lead nowhere.
  if (edges && edges.length) {
    var drawn = 0;
    var cap = 250; // reasonable cap — beyond this the canvas becomes unreadable
    for (var i = 0; i < edges.length && drawn < cap; i++) {
      var src = cardById[edges[i][0]];
      var dst = cardById[edges[i][1]];
      if (!src || !dst) continue;
      elements.push(arrowElement(src, dst));
      drawn += 1;
    }
  }

  return {
    type: "excalidraw",
    version: 2,
    source: "nexion-terraform-plan",
    elements: elements,
    appState: {
      viewBackgroundColor: "#ffffff",
      gridSize: null
    },
    files: {}
  };
}

// Straight center-to-center arrow with soft bindings to the endpoints: this
// way Excalidraw keeps the connection when the user moves the cards.
function arrowElement(src, dst) {
  var dx = dst.cx - src.cx;
  var dy = dst.cy - src.cy;
  return {
    id: nextId(),
    type: "arrow",
    x: src.cx, y: src.cy,
    width: Math.abs(dx), height: Math.abs(dy),
    angle: 0,
    strokeColor: "#868e96",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 1,
    strokeStyle: "solid",
    roughness: 0,
    opacity: 60,
    seed: seed(),
    version: 1,
    versionNonce: seed(),
    isDeleted: false,
    groupIds: [],
    frameId: null,
    roundness: { type: 2 },
    boundElements: [],
    updated: Date.now(),
    link: null,
    locked: false,
    startBinding: { elementId: src.id, focus: 0, gap: 6 },
    endBinding: { elementId: dst.id, focus: 0, gap: 6 },
    lastCommittedPoint: null,
    startArrowhead: null,
    endArrowhead: "arrow",
    points: [[0, 0], [dx, dy]]
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Canvas opening
//
// Preferred path: `nexion.canvas.showDialog` (floating, interactive). Fallback
// for older hosts: write the scene to a `.excalidraw` file and open it as a
// canvas tab via `nexion.tabs.openCanvas()` or the `nexion tab new` CLI.

function openArchitectureCanvas(plan, edges) {
  var scene = buildScene(plan, edges || []);
  var scenePath = canvasFilePath();
  var json = JSON.stringify(scene, null, 2);

  // Persist the scene on disk regardless: it acts as a snapshot for
  // *Show Architecture Canvas* (reopen) and as a fallback when the dialog
  // API is not available.
  if (typeof nexion.fs.writeFile === "function") {
    nexion.fs.writeFile(scenePath, json);
  } else {
    var r = nexion.process.spawn("sh", ["-c", "cat > " + shellQuote(scenePath)], { stdin: json });
    if (!r || r.exitCode !== 0) throw new Error("cannot write " + scenePath);
  }
  lastScenePath = scenePath;

  var mode = nexion.settings.get("canvasMode") || "dialog";
  var dialogOk = showCanvasDialog(json);
  if (dialogOk) return;
  if (mode === "dialog") return; // user asked for dialog: don't fall back to tab
  openCanvasFile(scenePath);
}

// Floating dialog with an interactive Excalidraw scene. Users can edit the
// scene and confirm: we persist the edited version by overwriting the file.
function showCanvasDialog(sceneJSON) {
  if (!nexion.canvas || typeof nexion.canvas.showDialog !== "function") return false;
  var theme = nexion.settings.get("canvasTheme") || "dark";
  try {
    nexion.canvas.showDialog(JSON.stringify({
      title: "Terraform Plan — Architecture",
      initialScene: sceneJSON,
      width: 1200,
      height: 780,
      readOnly: false,
      theme: theme === "light" ? "light" : "dark",
      saveButtonTitle: "Save",
      cancelButtonTitle: "Close"
    }), function (edited) {
      if (edited === null || edited === undefined) return;
      // Persist user edits to the file, so the next reopen shows the edited
      // version instead of regenerating from scratch.
      try {
        if (typeof nexion.fs.writeFile === "function" && lastScenePath) {
          nexion.fs.writeFile(lastScenePath, edited);
        }
      } catch (e) {}
    });
    return true;
  } catch (e) {
    return false;
  }
}

function canvasFilePath() {
  var raw = nexion.settings.get("canvasFile") || ".nexion.tfplan.excalidraw";
  return expandEnv(raw);
}

function openCanvasFile(scenePath) {
  var root = projectRoot();
  if (!root) return;

  // Prefer the direct API if available (Phase 2.5+): no subprocess, no main
  // thread deadlock, no timeout.
  if (nexion.tabs && typeof nexion.tabs.openCanvas === "function") {
    nexion.tabs.openCanvas(root, scenePath);
    return;
  }
  // CLI fallback for older hosts.
  var cli = findBinary("nexion");
  if (!cli) return;
  nexion.process.spawn(cli, ["tab", "new", "--kind", "canvas", "--path", root, "--file", scenePath]);
}

function truncate(s, n) {
  s = String(s || "");
  return s.length > n ? s.slice(0, n) + "…" : s;
}

// ─────────────────────────────────────────────────────────────────────────────
// Lifecycle

function activate() {
  nexion.ui.registerSidebarPanel({
    id: PANEL_ID,
    title: "TF Plan",
    icon: "cube.transparent",
    scope: "project"
  });
  nexion.ui.updateSidebarPanel(PANEL_ID,
    "# Terraform Plan\n\n" +
    "No plan analyzed yet.\n\n" +
    "- Click **TF Plan** in the toolbar, or\n" +
    "- `Cmd+Shift+P` → *Terraform: Run Plan (visual)*\n\n" +
    "After the analysis you'll see the detail here and the architecture canvas will open.\n"
  );

  nexion.commands.register("terraform.plan.run", function () { runPlan(); });
  nexion.commands.register("terraform.plan.analyze", function () { analyzeLastPlan(); });
  nexion.commands.register("terraform.plan.showDetails", function () { showLastDetails(); });
  nexion.commands.register("terraform.plan.showCanvas", function () { reopenCanvas(); });
}

function deactivate() {
  if (activePoll) { clearInterval(activePoll); activePoll = null; }
}
