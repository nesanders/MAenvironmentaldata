"""Semantic context evals for the AMEND AI Analysis feature.

Tests that the semantic context in docs/assets/db_semantic_context.txt
supports accurate SQL generation for common user questions.

Two-pass evaluation per case:
  1. Hard assertions: SQL runs, returns rows, avoids known anti-patterns
  2. LLM-as-judge: rubric scoring (1-5) via a second LLM call

Context sent to the model: only the "Global Data Notes" and "Key Join Relationships"
sections of db_semantic_context.txt (everything before the "Table Schemas" divider).
The full context
is ~20k tokens. The global notes + join relationships section (~1000 tokens) is what
actually governs SQL correctness for our eval cases — it contains the ALL CAPS warnings,
preferred table guidance, date format notes, and join pattern examples. If someone changes
these sections in generate_semantic_context.py, the evals will catch it.

Requires:
  - GROQ_API_KEY (preferred; model overridable with EVAL_MODEL) or OPENAI_API_KEY
  - duckdb (the AI Analysis page runs queries in DuckDB-WASM over the Parquet export,
    so the evals do too). Tables come from AMEND_PARQUET_DIR (a folder holding
    manifest.json and the .parquet files) or are downloaded from GCS.

Run with:
  pytest tests/test_semantic_evals.py -v

Results written to tests/eval_results/summary.json.
"""
import datetime
import hashlib
import json
import os
import re
import tempfile
import time
import urllib.request

import pytest
import yaml

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURES_PATH = os.path.join(os.path.dirname(__file__), "eval_fixtures.yaml")
EVAL_CONFIG_PATH = os.path.join(os.path.dirname(__file__), "eval_config.yaml")
RESULTS_DIR = os.path.join(os.path.dirname(__file__), "eval_results")
SUMMARY_PATH = os.path.join(RESULTS_DIR, "summary.json")
SEMANTIC_CONTEXT_PATH = os.path.join(REPO_ROOT, "docs", "assets", "db_semantic_context.txt")
MANIFEST_URL = "https://storage.googleapis.com/openamend-data/parquet/manifest.json"

# Eval providers, tried in order. GitHub Models is no longer usable: the old
# models.inference.ai.azure.com host does not resolve, and as of Dec 2026
# models.github.ai answers every path (even nonexistent ones) with a plain-text
# "200 OK". Groq comes first because it is the AI Analysis page's default provider.
# (llama-3.3-70b-versatile was removed from Groq by Dec 2026.)
GROQ_BASE = "https://api.groq.com/openai/v1"
GROQ_MODEL = os.environ.get("EVAL_MODEL") or "openai/gpt-oss-120b"
OPENAI_BASE = "https://api.openai.com/v1"
MODEL = "gpt-4o-mini"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _load_fixtures():
    with open(FIXTURES_PATH) as f:
        return yaml.safe_load(f)


def _load_config():
    if os.path.exists(EVAL_CONFIG_PATH):
        with open(EVAL_CONFIG_PATH) as f:
            return yaml.safe_load(f) or {}
    return {}


def _parquet_dir():
    """A folder holding manifest.json and the Parquet files: AMEND_PARQUET_DIR, or a
    temporary download of the current published build (~41 MB)."""
    local = os.environ.get("AMEND_PARQUET_DIR")
    if local:
        return local
    folder = tempfile.mkdtemp(prefix="amend_parquet_")
    with urllib.request.urlopen(MANIFEST_URL, timeout=60) as r:
        manifest = json.load(r)
    base = manifest["base_url"].rstrip("/") + "/"
    for info in manifest["tables"].values():
        urllib.request.urlretrieve(base + info["file"], os.path.join(folder, info["file"]))
    with open(os.path.join(folder, "manifest.json"), "w") as f:
        json.dump(manifest, f)
    return folder


def _open_duckdb(folder):
    """An in-memory DuckDB connection with one view per table, as on the page."""
    import duckdb

    with open(os.path.join(folder, "manifest.json")) as f:
        manifest = json.load(f)
    con = duckdb.connect()
    for name, info in manifest["tables"].items():
        path = os.path.join(folder, info["file"]).replace("'", "''")
        con.execute(f'CREATE VIEW "{name}" AS SELECT * FROM read_parquet(\'{path}\')')
    return con


def _semantic_context_hash():
    with open(SEMANTIC_CONTEXT_PATH, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()[:12]


class _ChatClient:
    """Minimal OpenAI-compatible chat client over urllib.

    The openai SDK silently returned a bare string when GitHub Models sent a
    non-JSON body, hiding the real error. This raises with the HTTP status and
    body instead, and needs no extra dependency.
    """

    def __init__(self, base_url, api_key):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key

    def list_models(self):
        """Model IDs the provider offers (for error messages); [] on failure."""
        import urllib.request
        req = urllib.request.Request(self.base_url + "/models", headers={
            "Authorization": "Bearer " + self.api_key, "User-Agent": "amend-semantic-evals/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return sorted(m["id"] for m in json.loads(resp.read())["data"])
        except Exception as e:  # noqa: BLE001 - diagnostics only
            return [f"(could not list models: {e})"]

    def chat(self, model, messages, temperature=0, max_tokens=800):
        import urllib.error
        import urllib.request
        payload = {"model": model, "messages": messages,
                   "temperature": temperature, "max_tokens": max_tokens}
        if "gpt-oss" in model:
            # Reasoning model: its hidden reasoning counts against max_tokens,
            # and a small budget leaves the visible answer empty.
            payload["reasoning_effort"] = "low"
        body = json.dumps(payload).encode()
        req = urllib.request.Request(
            self.base_url + "/chat/completions", data=body, method="POST",
            headers={"Content-Type": "application/json",
                     "Authorization": "Bearer " + self.api_key,
                     # Groq's Cloudflare front end rejects urllib's default
                     # "Python-urllib/x.y" agent (403, error code 1010).
                     "User-Agent": "amend-semantic-evals/1.0"})
        for attempt in range(4):
            try:
                with urllib.request.urlopen(req, timeout=120) as resp:
                    raw = resp.read().decode("utf-8", "replace")
                    status = resp.status
                break
            except urllib.error.HTTPError as e:
                raw = e.read().decode("utf-8", "replace")
                status = e.code
                if status == 429 and attempt < 3:  # free-tier rate limit
                    try:
                        wait = float(e.headers.get("Retry-After") or 20)
                    except ValueError:
                        wait = 20
                    if wait > 60:
                        # A long wait means a daily quota is used up; waiting would
                        # just hang the job. Fail now with the provider's message.
                        raise RuntimeError(
                            f"LLM rate limit from {self.base_url} asks to wait {wait:.0f}s "
                            f"(daily quota used up?): {raw[:300]}")
                    time.sleep(wait)
                    continue
                break
        if status != 200:
            hint = ""
            if "model_not_found" in raw or "does not exist" in raw:
                hint = "\nAvailable models: " + ", ".join(self.list_models())
            raise RuntimeError(f"LLM HTTP {status} from {self.base_url}: {raw[:500]}{hint}")
        try:
            return json.loads(raw)["choices"][0]["message"]["content"] or ""
        except (ValueError, KeyError, IndexError, TypeError):
            raise RuntimeError(f"Unexpected LLM response from {self.base_url}: {raw[:500]}")


EVAL_MODEL = [MODEL]  # set by the llm_client fixture; recorded in summary.json


def _make_client():
    """Return (client, model) for the first configured provider."""
    if os.environ.get("GROQ_API_KEY"):
        return _ChatClient(GROQ_BASE, os.environ["GROQ_API_KEY"]), GROQ_MODEL
    if os.environ.get("OPENAI_API_KEY"):
        return _ChatClient(OPENAI_BASE, os.environ["OPENAI_API_KEY"]), os.environ.get("EVAL_MODEL") or MODEL
    pytest.skip("No GROQ_API_KEY or OPENAI_API_KEY set — skipping evals")


def _extract_sql(text):
    """Extract SQL from a markdown code block or return the raw text."""
    match = re.search(r"```(?:sql)?\s*\n(.*?)```", text, re.DOTALL | re.IGNORECASE)
    if match:
        return match.group(1).strip()
    # Fallback: strip any prose before SELECT/WITH
    match = re.search(r"((?:WITH|SELECT)\s.+)", text, re.DOTALL | re.IGNORECASE)
    if match:
        return match.group(1).strip()
    return text.strip()


def _generate_sql(client, model, semantic_context, question):
    return client.chat(
        model=model,
        temperature=0,
        max_tokens=4000,
        messages=[
            {
                "role": "system",
                "content": (
                    "You are a DuckDB SQL expert. Given a question and database context, "
                    "return ONLY a DuckDB SQL query that answers the question. "
                    "Wrap the SQL in a ```sql code block. No explanation."
                ),
            },
            {
                "role": "user",
                "content": f"Database context:\n{semantic_context}\n\nQuestion: {question}",
            },
        ],
    )


def _judge_sql(client, model, question, sql, rubric, schema_excerpt):
    raw = client.chat(
        model=model,
        temperature=0,
        max_tokens=2000,
        messages=[
            {
                "role": "system",
                "content": (
                    "You are evaluating SQL generated by an AI for correctness. "
                    "Score 1-5 using the rubric. Respond with JSON only:\n"
                    '{"score": <1-5>, "reason": "<one sentence>", "fatal": <true|false>}\n'
                    "fatal=true means the query returns wrong or misleading results "
                    "(wrong table, missing required filter, wrong join)."
                ),
            },
            {
                "role": "user",
                "content": (
                    f"Question: {question}\n\n"
                    f"Generated SQL:\n{sql}\n\n"
                    f"Rubric:\n{rubric}\n\n"
                    f"Relevant schema:\n{schema_excerpt}"
                ),
            },
        ],
    )
    raw = raw.strip()
    # Strip markdown code block if present
    raw = re.sub(r"```(?:json)?\s*\n?", "", raw).strip("`").strip()
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return {"score": 1, "reason": f"Judge returned unparseable JSON: {raw[:200]}", "fatal": False}


def _run_sql(con, sql):
    try:
        cursor = con.cursor().execute(sql)
        rows = cursor.fetchall()
        cols = [d[0] for d in cursor.description] if cursor.description else []
        return rows, cols, None
    except Exception as e:
        return [], [], str(e)


# ---------------------------------------------------------------------------
# Session-scoped fixtures
# ---------------------------------------------------------------------------

def _extract_preamble(full_context):
    """Return the Global Data Notes + Key Join Relationships sections."""
    marker = "\n## Table Schemas and Sample Data"
    idx = full_context.find(marker)
    return full_context[:idx].strip() if idx != -1 else full_context[:4000]


def _extract_table_section(full_context, table_name):
    """Return the full schema section for a single table, or empty string if not found."""
    # Sections are delimited by ### TableName and the next ---
    pattern = rf"(### {re.escape(table_name)} \(.*?\n.*?)\n---"
    m = re.search(pattern, full_context, re.DOTALL)
    return m.group(1).strip() if m else ""


def build_eval_context(full_context, relevant_tables):
    """Build a per-case context: preamble + only the requested table schemas.

    GitHub Models free tier has a hard 8000-token limit. Sending the full ~20k-token
    context fails. Instead each eval case declares which tables it needs; we include
    only those schemas (~1000 tokens each) plus the preamble (~1200 tokens), keeping
    total well under the limit even as the context grows.
    """
    parts = [_extract_preamble(full_context)]
    if relevant_tables:
        parts.append("\n## Relevant Table Schemas\n")
        for table in relevant_tables:
            section = _extract_table_section(full_context, table)
            if section:
                parts.append(section)
    return "\n\n".join(parts)


@pytest.fixture(scope="session")
def semantic_context():
    assert os.path.exists(SEMANTIC_CONTEXT_PATH), (
        f"Semantic context not found: {SEMANTIC_CONTEXT_PATH}"
    )
    with open(SEMANTIC_CONTEXT_PATH) as f:
        return f.read()


@pytest.fixture(scope="session")
def duck():
    pytest.importorskip("duckdb")
    try:
        folder = _parquet_dir()
    except Exception as e:  # no network, or the manifest moved
        pytest.skip(f"Parquet tables unavailable ({e}); set AMEND_PARQUET_DIR")
    con = _open_duckdb(folder)
    yield con
    con.close()


@pytest.fixture(scope="session")
def llm_client():
    client, model = _make_client()
    EVAL_MODEL[0] = model
    return client, model


@pytest.fixture(scope="session")
def all_results():
    """Shared accumulator for per-case results, written to summary.json at session end."""
    return []


# ---------------------------------------------------------------------------
# Parametrized eval test
# ---------------------------------------------------------------------------

fixtures = _load_fixtures()


@pytest.mark.parametrize("case", fixtures, ids=[c["id"] for c in fixtures])
def test_eval_case(case, semantic_context, duck, llm_client, all_results):
    client, model = llm_client
    question = case["question"]
    t0 = time.monotonic()

    # Build per-case context: preamble + only the tables this case needs
    case_context = build_eval_context(semantic_context, case.get("relevant_tables", []))

    # --- Generate SQL ---
    raw_response = _generate_sql(client, model, case_context, question)
    sql = _extract_sql(raw_response)

    # --- Hard assertions ---
    rows, _, error = _run_sql(duck, sql)

    hard_pass = True
    hard_failure_reason = None

    if case.get("assert_sql_runs", True) and error:
        hard_pass = False
        hard_failure_reason = f"SQL error: {error}"

    if hard_pass and case.get("assert_nonempty", True) and len(rows) == 0:
        hard_pass = False
        hard_failure_reason = "Query returned 0 rows"

    for pattern in case.get("assert_sql_not_contains", []):
        if re.search(pattern, sql, re.IGNORECASE):
            hard_pass = False
            hard_failure_reason = f"SQL contains forbidden pattern: {pattern}"
            break

    # --- LLM judge ---
    rubric = case.get("judge_rubric", "Score 1-5 based on correctness.")
    judge_result = _judge_sql(client, model, question, sql, rubric, case_context)

    duration_ms = int((time.monotonic() - t0) * 1000)

    result = {
        "id": case["id"],
        "tags": case.get("tags", []),
        "passed_hard": hard_pass,
        "hard_failure_reason": hard_failure_reason,
        "judge_score": judge_result.get("score", 1),
        "judge_reason": judge_result.get("reason", ""),
        "judge_fatal": judge_result.get("fatal", False),
        "sql_generated": sql,
        "error": error,
        "duration_ms": duration_ms,
    }
    all_results.append(result)

    # Fail the test if hard assertions failed or judge says fatal
    assert hard_pass, (
        f"Hard assertion failed for '{case['id']}': {hard_failure_reason}\n"
        f"Generated SQL:\n{sql}"
    )
    assert not judge_result.get("fatal", False), (
        f"Judge flagged fatal error for '{case['id']}': {judge_result.get('reason')}\n"
        f"Generated SQL:\n{sql}"
    )


# ---------------------------------------------------------------------------
# Session teardown: write summary.json
# ---------------------------------------------------------------------------

@pytest.fixture(scope="session", autouse=True)
def write_summary(all_results):
    yield  # tests run here
    if not all_results:
        return

    os.makedirs(RESULTS_DIR, exist_ok=True)
    config = _load_config()

    total = len(all_results)
    hard_pass_count = sum(1 for r in all_results if r["passed_hard"])
    fatal_count = sum(1 for r in all_results if r["judge_fatal"])
    scores = [r["judge_score"] for r in all_results if r["judge_score"] is not None]
    mean_score = round(sum(scores) / len(scores), 2) if scores else None
    p50_score = sorted(scores)[len(scores) // 2] if scores else None

    summary = {
        "run_at": datetime.datetime.utcnow().isoformat() + "Z",
        "model": EVAL_MODEL[0],
        "judge_model": EVAL_MODEL[0],
        "semantic_context_hash": _semantic_context_hash(),
        "results": all_results,
        "summary": {
            "total": total,
            "hard_pass": hard_pass_count,
            "hard_pass_rate": round(hard_pass_count / total, 3) if total else 0,
            "fatal_failures": fatal_count,
            "mean_judge_score": mean_score,
            "p50_judge_score": p50_score,
        },
    }

    with open(SUMMARY_PATH, "w") as f:
        json.dump(summary, f, indent=2)

    print(f"\n=== Eval Summary ===")
    print(f"Hard pass: {hard_pass_count}/{total} ({summary['summary']['hard_pass_rate']:.0%})")
    print(f"Fatal failures: {fatal_count}")
    print(f"Mean judge score: {mean_score}/5")
    print(f"Results written to {SUMMARY_PATH}")

    # Apply CI thresholds
    min_hard_pass = config.get("fail_on_hard_pass_below", 0.80)
    max_fatal = config.get("fail_on_fatal_above", 0)

    assert summary["summary"]["hard_pass_rate"] >= min_hard_pass, (
        f"Hard pass rate {summary['summary']['hard_pass_rate']:.0%} < threshold {min_hard_pass:.0%}"
    )
    assert fatal_count <= max_fatal, (
        f"{fatal_count} fatal failure(s) exceed threshold of {max_fatal}"
    )
