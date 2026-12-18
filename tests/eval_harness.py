"""Run the semantic evals locally with Claude subagents as the SQL writer and judge.

CI runs tests/test_semantic_evals.py against Groq or OpenAI, which free-tier
quotas can stall. This harness runs the same cases with no API key: it writes
one self-contained prompt file per case, a Claude subagent answers each one,
and the harness checks the answers with the same code as CI (DuckDB over the
Parquet export, the fixtures' hard assertions, the judge rubric, the summary
and the thresholds in eval_config.yaml).

It tests the semantic context with a different model than the page's default
(openai/gpt-oss-120b), so a pass here is evidence the context is clear, not a
guarantee the production model will get it right.

Steps (run from the repo root):

  1. python tests/eval_harness.py prepare [--cases id,id]
       writes tests/eval_work/<case>/generate.md and prints the subagent prompts
  2. One subagent per case answers generate.md, writing <case>/answer.md.
     (Separate subagents keep cases independent of each other.)
  3. python tests/eval_harness.py check
       runs each answer's SQL in DuckDB, applies the hard assertions and writes
       <case>/check.json and <case>/judge.md
  4. A subagent answers each judge.md, writing <case>/judge.json.
     One subagent may judge several cases; each judge.md stands alone.
  5. python tests/eval_harness.py report --model <writer> --judge-model <judge>
       writes tests/eval_work/summary.json, prints the same markdown as the PR
       comment, and exits 1 if a threshold fails.

Options: --work DIR (default tests/eval_work). The Parquet tables come from
AMEND_PARQUET_DIR, or are downloaded from GCS (~41 MB).
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import semantic_evals_lib as lib  # noqa: E402

DEFAULT_WORK = os.path.join(lib.TESTS_DIR, "eval_work")

GENERATE_TEMPLATE = """# Semantic eval: SQL writer, case `{id}`

You are the SQL writer in an evaluation of a database context document. Treat the
two messages below as a chat request and answer it. Use ONLY the information in
this file: do not open other files, search the repository, look up the data, or
run queries. The point is to test whether this context alone is enough.

## System message

{system}

## User message

{user}

## How to answer

Write your reply to the user message (the SQL in a ```sql code block, as the system
message asks) to this file with the Write tool:

    {answer_path}

Then reply with the single word "done".
"""

JUDGE_TEMPLATE = """# Semantic eval: judge, case `{id}`

You are the judge in an evaluation of AI-generated SQL. Treat the two messages
below as a chat request and answer it. Use only what is in this file; do not
open other files or run queries.

## System message

{system}

## User message

{user}

## How to answer

Write only the JSON object the system message asks for to this file with the
Write tool:

    {judge_path}

Then reply with the single word "done".
"""

AGENT_PROMPT = ("Read the file {path} and do exactly what it says. Do not read any other "
                "file, search the repository, or run commands.")


def _case_dir(work, case_id):
    return os.path.join(work, case_id)


def _selected(cases, ids):
    if not ids:
        return cases
    wanted = set(ids.split(","))
    unknown = wanted - {c["id"] for c in cases}
    if unknown:
        sys.exit(f"Unknown case id(s): {', '.join(sorted(unknown))}")
    return [c for c in cases if c["id"] in wanted]


def cmd_prepare(args):
    context = lib.load_semantic_context()
    cases = _selected(lib.load_fixtures(), args.cases)
    os.makedirs(args.work, exist_ok=True)
    plan = {"context_hash": lib.semantic_context_hash(context), "cases": [c["id"] for c in cases]}
    with open(os.path.join(args.work, "plan.json"), "w") as f:
        json.dump(plan, f, indent=2)
    for case in cases:
        d = _case_dir(args.work, case["id"])
        os.makedirs(d, exist_ok=True)
        for stale in ("answer.md", "check.json", "judge.md", "judge.json"):
            if os.path.exists(os.path.join(d, stale)):
                os.remove(os.path.join(d, stale))
        system, user = lib.generate_messages(
            lib.build_eval_context(context, case.get("relevant_tables", [])), case["question"])
        with open(os.path.join(d, "generate.md"), "w") as f:
            f.write(GENERATE_TEMPLATE.format(
                id=case["id"], system=system["content"], user=user["content"],
                answer_path=os.path.abspath(os.path.join(d, "answer.md"))))
    print(f"Prepared {len(cases)} case(s) in {args.work} (context {plan['context_hash']}).")
    print("Subagent prompts, one per case:")
    for case in cases:
        path = os.path.abspath(os.path.join(_case_dir(args.work, case["id"]), "generate.md"))
        print(f"- {case['id']}: " + AGENT_PROMPT.format(path=path))


def _plan(work):
    try:
        with open(os.path.join(work, "plan.json")) as f:
            return json.load(f)
    except OSError:
        sys.exit(f"No plan in {work}: run `prepare` first.")


def cmd_check(args):
    plan = _plan(args.work)
    context = lib.load_semantic_context()
    if lib.semantic_context_hash(context) != plan["context_hash"]:
        sys.exit("The semantic context changed since `prepare`; run `prepare` again.")
    cases = {c["id"]: c for c in lib.load_fixtures()}
    con = lib.open_duckdb(lib.parquet_dir())
    for case_id in plan["cases"]:
        case, d = cases[case_id], _case_dir(args.work, case_id)
        answer_path = os.path.join(d, "answer.md")
        if not os.path.exists(answer_path):
            print(f"- {case_id}: no answer.md, not tested")
            continue
        with open(answer_path) as f:
            sql = lib.extract_sql(f.read())
        rows, cols, error = lib.run_sql(con, sql)
        hard_pass, reason = lib.hard_check(case, sql, rows, error)
        with open(os.path.join(d, "check.json"), "w") as f:
            json.dump({"sql": sql, "error": error, "passed_hard": hard_pass,
                       "hard_failure_reason": reason, "row_count": len(rows),
                       "columns": cols, "preview": [list(r) for r in rows[:5]]},
                      f, indent=2, default=str)
        system, user = lib.judge_messages(
            case["question"], sql, case.get("judge_rubric", "Score 1-5 based on correctness."),
            lib.table_sections(context, case.get("relevant_tables", [])))
        with open(os.path.join(d, "judge.md"), "w") as f:
            f.write(JUDGE_TEMPLATE.format(
                id=case_id, system=system["content"], user=user["content"],
                judge_path=os.path.abspath(os.path.join(d, "judge.json"))))
        status = "ok" if hard_pass else f"HARD FAIL: {reason.splitlines()[0]}"
        print(f"- {case_id}: {len(rows)} rows, {status}")
    print("Judge prompts:")
    for case_id in plan["cases"]:
        path = os.path.join(_case_dir(args.work, case_id), "judge.md")
        if os.path.exists(path):
            print(f"- {case_id}: " + AGENT_PROMPT.format(path=os.path.abspath(path)))


def cmd_report(args):
    plan = _plan(args.work)
    cases = {c["id"]: c for c in lib.load_fixtures()}
    results = []
    for case_id in plan["cases"]:
        d = _case_dir(args.work, case_id)
        base = {"id": case_id, "tags": cases[case_id].get("tags", []), "cached": False}
        try:
            with open(os.path.join(d, "check.json")) as f:
                check = json.load(f)
            with open(os.path.join(d, "judge.json")) as f:
                judge = lib.parse_judge(f.read())
        except OSError:
            results.append(dict(base, status="untested", passed_hard=False, judge_score=None,
                                judge_fatal=False, judge_reason="", untested_reason="no answer or judgement"))
            continue
        fatal = bool(judge.get("fatal", False))
        results.append(dict(
            base, status="passed" if check["passed_hard"] and not fatal else "failed",
            passed_hard=check["passed_hard"], hard_failure_reason=check["hard_failure_reason"],
            judge_score=judge.get("score", 1), judge_reason=judge.get("reason", ""),
            judge_fatal=fatal, sql_generated=check["sql"], error=check["error"]))
    summary = lib.build_summary(results, args.model, args.judge_model, plan["context_hash"])
    path = os.path.join(args.work, "summary.json")
    lib.write_summary(summary, path)
    sys.path.insert(0, lib.TESTS_DIR)
    from post_eval_comment import format_comment
    print(format_comment(summary))
    print(f"\nSummary written to {path}")
    failures = lib.threshold_failures(summary)
    for msg in failures:
        print("THRESHOLD FAILED: " + msg)
    return 1 if failures else 0


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--work", default=DEFAULT_WORK, help="working folder (default tests/eval_work)")
    sub = p.add_subparsers(dest="cmd", required=True)
    sp = sub.add_parser("prepare", help="write one SQL-writer prompt per case")
    sp.add_argument("--cases", help="comma-separated case ids (default: all)")
    sub.add_parser("check", help="run the answers' SQL and write judge prompts")
    sr = sub.add_parser("report", help="summarize answers and judgements")
    sr.add_argument("--model", default="claude-subagent", help="label for the SQL writer")
    sr.add_argument("--judge-model", default="claude-subagent", help="label for the judge")
    args = p.parse_args(argv)
    return {"prepare": cmd_prepare, "check": cmd_check, "report": cmd_report}[args.cmd](args) or 0


if __name__ == "__main__":
    sys.exit(main())
