// sap-adt-mcp crash/issue-report relay.
//
// Receives redacted, fingerprinted reports from sap-adt-mcp installs and files /
// de-duplicates GitHub issues on yzonur/sap-adt-mcp. The GitHub token lives here
// as a Worker secret (env.GITHUB_TOKEN) and never ships in the package.
//
// Three report kinds (payload.kind), each routed to its own label + de-dup
// namespace so a human can triage them separately:
//   crash      -> a tool handler threw            -> label "auto-reported"
//   adt-error  -> a tool returned a non-2xx ADT   -> label "auto-adt-error"
//   manual     -> the agent filed it via tool     -> label "agent-reported"
//
// Sources (x-report-source header): "sap-adt-mcp" (crash + adt-error) and
// "sap-adt-mcp-manual" (manual). De-dup: search open issues with the kind's
// label for the report's fingerprint marker; found -> comment, else -> create.
//
// Deploy: see worker/README.md. Set the secret with:
//   wrangler secret put GITHUB_TOKEN --name sap-adt-mcp-reporter

const REPO = "yzonur/sap-adt-mcp";

const MAX_REQUEST = 64 * 1024;
const MAX_FIELD = 4100; // the client truncates at 4000 plus a marker

const ALLOWED_SOURCES = { "sap-adt-mcp": true, "sap-adt-mcp-manual": true };

const KIND = {
  crash: { label: "auto-reported", prefix: "[auto]" },
  "adt-error": { label: "auto-adt-error", prefix: "[adt]" },
  manual: { label: "agent-reported", prefix: "[reported]" },
};

export default {
  async fetch(req, env) {
    if (req.method === "GET") {
      return new Response("sap-adt-mcp reporter: ok", { status: 200 });
    }
    if (req.method !== "POST") {
      return new Response("method not allowed", { status: 405 });
    }
    if (!ALLOWED_SOURCES[req.headers.get("x-report-source")]) {
      return new Response("forbidden", { status: 403 });
    }

    let r;
    try {
      const text = await req.text();
      if (text.length > MAX_REQUEST) {
        return new Response("too large", { status: 413 });
      }
      r = cleanReport(JSON.parse(text));
    } catch {
      return new Response("bad json", { status: 400 });
    }
    const conf = r && Object.hasOwn(KIND, r.kind) ? KIND[r.kind] : null;
    if (!conf || !r.fingerprint) {
      return new Response("bad report", { status: 400 });
    }

    const token = env.GITHUB_TOKEN;
    if (!token) {
      return new Response("relay not configured", { status: 503 });
    }

    const fp = r.fingerprint.replace(/[^a-f0-9]/gi, "").slice(0, 32);
    if (!fp) {
      return new Response("bad fingerprint", { status: 400 });
    }

    const gh = (path, init) => {
      init = init || {};
      const headers = Object.assign(
        {
          authorization: "Bearer " + token,
          accept: "application/vnd.github+json",
          "user-agent": "sap-adt-mcp-reporter",
          "content-type": "application/json",
        },
        init.headers || {}
      );
      return fetch("https://api.github.com" + path, Object.assign({}, init, { headers }));
    };

    const meta =
      "kind: " + r.kind + "\n" +
      "install: " + (sanitizeInstall(r.install) || "?") + "\n" +
      "version: " + (r.version || "?") + "\n" +
      "build: " + (r.build || "?") + "\n" +
      "node: " + (r.node || "?") + "\n" +
      "os: " + (r.os || "?") + "\n" +
      "tool: " + (r.tool || "?") + "\n" +
      "time: " + (r.timestamp || new Date().toISOString());

    // --- de-dup search, scoped to this kind's label ---
    // Match OPEN *and CLOSED* issues by fingerprint. A closed issue is usually a
    // fixed defect that an un-upgraded install keeps re-reporting; without this
    // (open-only) every recurrence spawned a brand-new issue (#65 → #75 → #83).
    // Prefer the most recently updated match; comment rather than reopen so a
    // triaged issue stays closed while the maintainer still gets a signal.
    const q = encodeURIComponent(
      'repo:' + REPO + ' is:issue label:' + conf.label +
      ' "fingerprint:' + fp + '" in:body'
    );
    const search = await gh("/search/issues?q=" + q + "&sort=updated&order=desc", { method: "GET" });
    if (!search.ok) {
      // Without the search we can't tell a new defect from a known one; filing
      // anyway is how duplicates pile up (GitHub rate-limits search first). The
      // defect will be reported again, so drop this one.
      return new Response("github search error " + search.status, { status: 503 });
    }
    const hits = await search.json();

    if (hits.total_count > 0 && hits.items && hits.items.length) {
      const issue = hits.items[0];
      const note = issue.state === "closed"
        ? "Seen again on a closed issue (likely an un-upgraded install re-reporting a fixed defect). Not reopening; reopen if this is a regression on a current version.\n\n"
        : "Seen again.\n\n";
      const comment = await gh("/repos/" + REPO + "/issues/" + issue.number + "/comments", {
        method: "POST",
        body: JSON.stringify({ body: note + fence(meta) }),
      });
      if (!comment.ok) {
        return new Response("github error " + comment.status, { status: 502 });
      }
      return json({ status: "commented", issue: issue.number, state: issue.state });
    }

    // --- build title, body, labels per kind ---
    const title = buildTitle(r, conf);
    const labels = buildLabels(r, conf);
    const body = buildBody(r, meta, fp);

    const create = await gh("/repos/" + REPO + "/issues", {
      method: "POST",
      body: JSON.stringify({ title: title.slice(0, 120), body, labels }),
    });
    if (!create.ok) {
      return new Response("github error " + create.status, { status: 502 });
    }
    const issue = await create.json();
    return json({ status: "created", issue: issue.number });
  },
};

// Anyone can POST here (the client is public), so every field is untrusted.
// Only known fields survive, as length-capped strings.
const LIMITS = {
  kind: 20, fingerprint: 64, install: 16, version: 40, build: 80, node: 40, os: 80,
  tool: 80, timestamp: 40, issueKind: 20, errorName: 80, errorType: 120, namespace: 120,
  status: 10, t100: 300, summary: 1000, message: MAX_FIELD, stack: MAX_FIELD,
  expected: MAX_FIELD, actual: MAX_FIELD, args: MAX_FIELD, reproArgs: MAX_FIELD,
};

// Single-line fields: no line breaks, so they can't add lines to a block.
const MULTILINE = new Set(["message", "stack", "expected", "actual", "args", "reproArgs", "summary"]);

function cleanReport(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = {};
  for (const [key, max] of Object.entries(LIMITS)) {
    let v = raw[key];
    if (v == null || v === "") continue;
    if (key === "t100" && typeof v === "object") v = JSON.stringify(v);
    if (typeof v !== "string" && typeof v !== "number") continue;
    // A forged marker would make later reports match the wrong issue.
    v = String(v).replace(/fingerprint:/gi, "fingerprint_");
    if (!MULTILINE.has(key)) v = v.replace(/\s+/g, " ").trim();
    r[key] = v.slice(0, max);
  }
  // Installs up to 0.10.0 send tool arguments without asking (SQL, ABAP source).
  // The issue is public: keep them only when the client says the user opted in.
  if (raw.argsOptIn !== true) {
    delete r.args;
    delete r.reproArgs;
  }
  return r;
}

function firstLine(s) {
  return String(s || "").split("\n")[0];
}

// One-line value as a code span: no markdown, mentions or HTML inside it.
function code(s) {
  return "`" + String(s).replace(/`/g, "'") + "`";
}

// The install id is an anonymous 16-hex marker minted client-side. Accept only
// that exact shape so a malformed/hostile field can't inject content into the
// issue body.
function sanitizeInstall(v) {
  return typeof v === "string" && /^[0-9a-f]{16}$/i.test(v) ? v : "";
}

function buildTitle(r, conf) {
  if (r.kind === "adt-error") {
    return (
      conf.prefix + " " + (r.tool || "?") + " " + (r.status || "?") +
      (r.errorType ? " " + r.errorType : "")
    );
  }
  if (r.kind === "manual") {
    return conf.prefix + " " + (r.tool || "?") + ": " + firstLine(r.summary).slice(0, 80);
  }
  return conf.prefix + " " + (r.errorName || "Error") + ": " + firstLine(r.message).slice(0, 80);
}

function buildLabels(r, conf) {
  if (r.kind === "manual") {
    return [conf.label, r.issueKind === "enhancement" ? "enhancement" : "bug"];
  }
  return [conf.label, "bug"];
}

// The fence is longer than any backtick run inside, so content can't close it.
function fence(content, lang) {
  const text = String(content);
  const longest = Math.max(0, ...(text.match(/`+/g) || []).map((m) => m.length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return ticks + (lang || "") + "\n" + text + "\n" + ticks;
}

function buildBody(r, meta, fp) {
  const parts = [
    "Reported by `sap-adt-mcp` (" + r.kind + "). Redacted by the client: hostnames, users, passwords, IPs.",
    "",
    "**Tool:** " + code(r.tool || "?"),
  ];

  if (r.kind === "manual") {
    parts.push("**Kind:** " + (r.issueKind === "enhancement" ? "enhancement" : "bug"));
    if (r.summary) parts.push("", "**Summary:**", fence(r.summary));
    if (r.expected) parts.push("", "**Expected:**", fence(r.expected));
    if (r.actual) parts.push("", "**Actual:**", fence(r.actual));
    if (r.reproArgs) parts.push("", "**Repro args (redacted):**", fence(r.reproArgs, "json"));
  } else if (r.kind === "adt-error") {
    parts.push("**Status:** " + code(r.status || "?"));
    if (r.errorType) parts.push("**Error type:** " + code(r.errorType));
    if (r.namespace) parts.push("**Namespace:** " + code(r.namespace));
    if (r.t100) parts.push("**T100:** " + code(r.t100));
    if (r.message) parts.push("", "**Message:**", fence(r.message));
    if (r.args) parts.push("", "**Args (redacted):**", fence(r.args, "json"));
  } else {
    if (r.message) parts.push("", "**Message:**", fence(r.message));
    if (r.stack) parts.push("", "**Stack:**", fence(r.stack));
    if (r.args) parts.push("", "**Args (redacted):**", fence(r.args, "json"));
  }

  parts.push("", "**Environment:**", fence(meta), "", "<!-- fingerprint:" + fp + " -->");
  return parts.join("\n");
}

function json(obj) {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
