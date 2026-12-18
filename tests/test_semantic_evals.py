"""Semantic context evals for the AMEND AI Analysis feature.

Tests that the semantic context in docs/assets/db_semantic_context.txt
supports accurate SQL generation for common user questions.

Two-pass evaluation per case:
  1. Hard assertions: SQL runs in DuckDB, returns rows, avoids known anti-patterns
  2. LLM-as-judge: rubric scoring (1-5) via a second LLM call

Context sent to the model: the "Global Data Notes" and "Key Join Relationships"
sections of db_semantic_context.txt plus the sections of the tables each case
lists in eval_fixtures.yaml. The judge sees only those table sections.

Free-tier quota (Groq allows ~200k tokens a day per model):
  - A case whose LLM call is rate-limited is recorded as "untested" and skipped,
    not failed. Thresholds count tested cases only.
  - Passing results are cached in tests/eval_results/cache.json (kept between CI
    runs by actions/cache), keyed on the case, its context, the prompts, the
    models and the DuckDB version. A re-run only spends tokens on cases that
    failed or were not tested. EVAL_NO_CACHE=1 ignores the cache.
  - The judge runs on a smaller model with its own quota (JUDGE_MODEL, default
    openai/gpt-oss-20b on Groq).

Requires:
  - GROQ_API_KEY (preferred; EVAL_MODEL / JUDGE_MODEL override the models,
    EVAL_BASE_URL another OpenAI-compatible endpoint) or OPENAI_API_KEY
  - duckdb. Tables come from AMEND_PARQUET_DIR (a folder holding manifest.json
    and the .parquet files) or are downloaded from GCS.

Run with:
  pytest tests/test_semantic_evals.py -v

To run the same cases with Claude subagents instead of an API, see
tests/eval_harness.py. Results are written to tests/eval_results/summary.json.
"""
import os
import time

import pytest

import semantic_evals_lib as lib

GROQ_BASE = "https://api.groq.com/openai/v1"
OPENAI_BASE = "https://api.openai.com/v1"
# llama-3.3-70b-versatile was removed from Groq by Dec 2026. GitHub Models no
# longer serves inference (models.github.ai answers every path with "200 OK").
GROQ_MODEL = "openai/gpt-oss-120b"
GROQ_JUDGE_MODEL = "openai/gpt-oss-20b"
OPENAI_MODEL = "gpt-4o-mini"

RUN = {"model": None, "judge_model": None, "client": None}


def _make_client():
    """Return (client, model, judge_model) for the first configured provider."""
    if os.environ.get("GROQ_API_KEY"):
        model = os.environ.get("EVAL_MODEL") or GROQ_MODEL
        return (lib.ChatClient(os.environ.get("EVAL_BASE_URL") or GROQ_BASE, os.environ["GROQ_API_KEY"]), model,
                os.environ.get("JUDGE_MODEL") or GROQ_JUDGE_MODEL)
    if os.environ.get("OPENAI_API_KEY"):
        model = os.environ.get("EVAL_MODEL") or OPENAI_MODEL
        return (lib.ChatClient(OPENAI_BASE, os.environ["OPENAI_API_KEY"]), model,
                os.environ.get("JUDGE_MODEL") or model)
    pytest.skip("No GROQ_API_KEY or OPENAI_API_KEY set — skipping evals")


# ---------------------------------------------------------------------------
# Session-scoped fixtures
# ---------------------------------------------------------------------------

@pytest.fixture(scope="session")
def semantic_context():
    assert os.path.exists(lib.SEMANTIC_CONTEXT_PATH), (
        f"Semantic context not found: {lib.SEMANTIC_CONTEXT_PATH}")
    return lib.load_semantic_context()


@pytest.fixture(scope="session")
def duck():
    pytest.importorskip("duckdb")
    try:
        folder = lib.parquet_dir()
    except Exception as e:  # no network, or the manifest moved
        pytest.skip(f"Parquet tables unavailable ({e}); set AMEND_PARQUET_DIR")
    con = lib.open_duckdb(folder)
    yield con
    con.close()


@pytest.fixture(scope="session")
def llm_client():
    client, model, judge_model = _make_client()
    RUN.update(client=client, model=model, judge_model=judge_model)
    return client, model, judge_model


@pytest.fixture(scope="session")
def cache():
    return {} if os.environ.get("EVAL_NO_CACHE") else lib.load_cache()


@pytest.fixture(scope="session")
def all_results():
    """Shared accumulator for per-case results, written to summary.json at session end."""
    return []


def _judge(client, judge_model, model, messages):
    """Judge with the judge model; fall back to the main model if it is unavailable."""
    try:
        return client.chat(model=judge_model, temperature=0, max_tokens=2000, messages=messages)
    except lib.RateLimited:
        raise
    except RuntimeError as e:
        if judge_model != model and ("model_not_found" in str(e) or "does not exist" in str(e)):
            RUN["judge_model"] = model
            return client.chat(model=model, temperature=0, max_tokens=2000, messages=messages)
        raise


# ---------------------------------------------------------------------------
# Parametrized eval test
# ---------------------------------------------------------------------------

fixtures = lib.load_fixtures()


@pytest.mark.parametrize("case", fixtures, ids=[c["id"] for c in fixtures])
def test_eval_case(case, semantic_context, duck, llm_client, cache, all_results):
    client, model, judge_model = llm_client
    case_context = lib.build_eval_context(semantic_context, case.get("relevant_tables", []))
    key = lib.cache_key(case, case_context, model, judge_model)
    if key in cache:
        all_results.append(dict(cache[key], cached=True))
        return

    t0 = time.monotonic()
    try:
        raw = client.chat(model=model, temperature=0, max_tokens=4000,
                          messages=lib.generate_messages(case_context, case["question"]))
        sql = lib.extract_sql(raw)
        rows, _, error = lib.run_sql(duck, sql)
        hard_pass, hard_reason = lib.hard_check(case, sql, rows, error)
        judge = lib.parse_judge(_judge(client, RUN["judge_model"], model, lib.judge_messages(
            case["question"], sql, case.get("judge_rubric", "Score 1-5 based on correctness."),
            lib.table_sections(semantic_context, case.get("relevant_tables", [])))))
    except lib.RateLimited as e:
        all_results.append({"id": case["id"], "tags": case.get("tags", []), "status": "untested",
                            "untested_reason": str(e), "passed_hard": False, "judge_score": None,
                            "judge_fatal": False, "judge_reason": "", "cached": False})
        pytest.skip(f"Not tested, LLM rate limit: {e}")

    fatal = bool(judge.get("fatal", False))
    result = {
        "id": case["id"],
        "tags": case.get("tags", []),
        "status": "passed" if hard_pass and not fatal else "failed",
        "passed_hard": hard_pass,
        "hard_failure_reason": hard_reason,
        "judge_score": judge.get("score", 1),
        "judge_reason": judge.get("reason", ""),
        "judge_fatal": fatal,
        "sql_generated": sql,
        "error": error,
        "duration_ms": int((time.monotonic() - t0) * 1000),
        "cached": False,
    }
    all_results.append(result)
    if result["status"] == "passed":
        cache[key] = result

    assert hard_pass, f"Hard assertion failed for '{case['id']}': {hard_reason}\nGenerated SQL:\n{sql}"
    assert not fatal, (f"Judge flagged fatal error for '{case['id']}': {judge.get('reason')}\n"
                       f"Generated SQL:\n{sql}")


# ---------------------------------------------------------------------------
# Session teardown: write summary.json and the cache, apply thresholds
# ---------------------------------------------------------------------------

@pytest.fixture(scope="session", autouse=True)
def write_summary(all_results, cache):
    yield  # tests run here
    if not all_results:
        return
    if not os.environ.get("EVAL_NO_CACHE"):
        lib.save_cache(cache)
    summary = lib.build_summary(all_results, RUN["model"], RUN["judge_model"],
                                lib.semantic_context_hash())
    lib.write_summary(summary)
    s = summary["summary"]

    print("\n=== Eval Summary ===")
    print(f"Tested: {s['tested']}/{s['total']} ({s['cached']} from cache)")
    if s["tested"]:
        print(f"Hard pass: {s['hard_pass']}/{s['tested']} ({s['hard_pass_rate']:.0%})")
    print(f"Fatal failures: {s['fatal_failures']}")
    print(f"Mean judge score: {s['mean_judge_score']}/5")
    if s["untested"]:
        print(f"Not tested (rate limit): {', '.join(s['untested'])}")
    print(f"Results written to {lib.SUMMARY_PATH}")

    failures = lib.threshold_failures(summary)
    assert not failures, "; ".join(failures)
