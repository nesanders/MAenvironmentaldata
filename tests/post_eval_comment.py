"""Post eval summary.json as a PR comment via the GitHub API.

Usage (called from GHA workflow):
  python tests/post_eval_comment.py

Environment variables required:
  GITHUB_TOKEN       - GitHub Actions token with pull-requests:write permission
  GITHUB_REPOSITORY  - e.g. "nesanders/MAenvironmentaldata"
  PR_NUMBER          - pull request number (set in workflow from github.event.number)
"""
import json
import os
import sys
import urllib.request
import urllib.error

SUMMARY_PATH = os.path.join(os.path.dirname(__file__), "eval_results", "summary.json")


def _score(value):
    return "n/a" if value is None else f"{value}/5"


def format_comment(summary_data):
    s = summary_data["summary"]
    total = s["total"]
    tested = s.get("tested", total)
    untested = s.get("untested", [])
    hard_rate = s.get("hard_pass_rate")
    failed = s["fatal_failures"] > 0 or (hard_rate is not None and hard_rate < 0.80)
    status_icon = "❌" if failed else ("⚠️" if untested else "✅")

    model = summary_data.get("model") or "the eval model"
    judge = summary_data.get("judge_model") or model
    rate = f"{s['hard_pass']}/{tested} ({hard_rate:.0%})" if tested else "n/a"
    lines = [
        f"## {status_icon} Semantic Eval Results",
        "",
        "Each eval sends a natural-language question plus the relevant table schemas from "
        f"`db_semantic_context.txt` to `{model}`, runs the generated SQL in DuckDB over the "
        f"Parquet export (as the Ask AI page does), then scores it with `{judge}` against a "
        "per-case rubric. Hard pass = SQL ran and returned rows without hitting any known "
        "anti-patterns. Fatal = judge determined the query would return wrong or misleading results.",
        "",
    ]
    if untested:
        lines += [
            f"**{len(untested)} of {total} cases were not tested** because the LLM provider's "
            "rate limit was reached: " + ", ".join(f"`{u}`" for u in untested) + ". "
            "Re-run the job once the quota recovers; cases that passed are cached and not re-sent.",
            "",
        ]
    lines += [
        "| Metric | Value |",
        "|--------|-------|",
        f"| Tested | {tested}/{total} ({s.get('cached', 0)} reused from cache) |",
        f"| Hard pass rate | {rate} |",
        f"| Fatal failures | {s['fatal_failures']} |",
        f"| Mean judge score | {_score(s.get('mean_judge_score'))} |",
        f"| P50 judge score | {_score(s.get('p50_judge_score'))} |",
        f"| Model / judge | {model} / {judge} |",
        f"| Semantic context hash | `{summary_data.get('semantic_context_hash', 'n/a')}` |",
        "",
        "<details><summary>Per-case results</summary>",
        "",
        "| ID | Hard pass | Score | Fatal | Reason |",
        "|----|-----------|-------|-------|--------|",
    ]

    for r in summary_data.get("results", []):
        if r.get("status") == "untested":
            lines.append(f"| `{r['id']}` | not tested | | | rate limit |")
            continue
        hard = "✅" if r["passed_hard"] else "❌"
        fatal = "⚠️ YES" if r["judge_fatal"] else "no"
        reason = (r.get("judge_reason") or "").replace("|", "\\|").replace("\n", " ")
        if not r["passed_hard"] and r.get("hard_failure_reason"):
            reason = (r["hard_failure_reason"].splitlines()[0][:150] + " · " + reason).replace("|", "\\|")
        cached = " (cached)" if r.get("cached") else ""
        lines.append(f"| `{r['id']}`{cached} | {hard} | {r['judge_score']}/5 | {fatal} | {reason} |")

    lines += ["", "</details>"]
    return "\n".join(lines)


def post_comment(body):
    token = os.environ.get("GITHUB_TOKEN")
    repo = os.environ.get("GITHUB_REPOSITORY")
    pr_number = os.environ.get("PR_NUMBER")

    if not all([token, repo, pr_number]):
        print("Missing GITHUB_TOKEN, GITHUB_REPOSITORY, or PR_NUMBER — skipping comment")
        return

    url = f"https://api.github.com/repos/{repo}/issues/{pr_number}/comments"
    payload = json.dumps({"body": body}).encode()
    req = urllib.request.Request(
        url,
        data=payload,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req) as resp:
            print(f"Posted PR comment (status {resp.status})")
    except urllib.error.HTTPError as e:
        print(f"Failed to post PR comment: {e.code} {e.reason}")
        sys.exit(1)


if __name__ == "__main__":
    if not os.path.exists(SUMMARY_PATH):
        print(f"summary.json not found at {SUMMARY_PATH} — nothing to post")
        sys.exit(0)

    with open(SUMMARY_PATH) as f:
        data = json.load(f)

    untested = data["summary"].get("untested") or []
    if untested:
        # An annotation on the Actions run page (pytest captures the test session's own output).
        print(f"::warning::{len(untested)} eval case(s) not tested (LLM rate limit): "
              f"{', '.join(untested)}. Re-run the job later; passing cases are cached.")
    body = format_comment(data)
    print(body)
    post_comment(body)
