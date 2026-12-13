#!/usr/bin/env python3
"""Screen check for qa-explore. Reads TYPESAFE_API_KEY from the environment.

    echo '{"fields":[{"label":..,"value":..}],"messages":[..]}' | jev.py --share-synthetic screen
    jev.py --share-synthetic calibrate labelled.jsonl

Three rules that are real and NOT codeable. Anything a Python assert can decide —
arithmetic, allowed status sets, date ordering — belongs in an assert, not here.

MEASURED 2026-09-20, and the reason this takes extracted fields and refuses a DOM dump:
  named rule + extracted values ... 0.97 broken / 0.07 clean   (discriminates)
  whole document + raw DOM blob ... 0.39 broken / 0.38 clean   (does not)
jev decides; it does not read. Extract before you ask.

Any failure exits non-zero with one line. The check is advisory: a dead check means run
the session without it, never stop the session.
"""
import json
import os
import re
import sys
import urllib.error
import urllib.request

URL = "https://api.typesafe.ai/v1/systemone"

QUESTIONS = {
    "internals_visible": {
        "type": "noul",
        "instructions": "Do any of these values expose something the product meant to keep "
        "inside — a database column name like `r_scan_start_date`, a SQL fragment, a stack "
        "trace, a UUID or internal id where a name belongs, a null/undefined/NaN rendered "
        "as text? A deliberate technical label a user is expected to read, such as a UPC or "
        "an order number, is not an exposure.",
    },
    "label_mismatch": {
        "type": "noul",
        "instructions": "Read each label against the value beneath it. Does any value "
        "disagree in kind or meaning with what its label promises — a count under a money "
        "label, a date where the label says a name, a percentage that is plainly a ratio, a "
        "value whose sign contradicts the label? Judge the pairing, not whether the number "
        "itself is correct.",
    },
    "message_actionable": {
        "type": "noul",
        "instructions": "Take only `messages` — errors, empty states, warnings shown to the "
        "user. Does at least one of them fail to tell the user what to do next, or state a "
        "cause they cannot act on? No messages at all means no: answer 0.",
    },
}


SENSITIVE_FIELD = re.compile(
    r"\b(password|secret|token|credential|api[\s_-]*key|session|cookie|email|phone|address)\b", re.I
)
PRIVATE_TEXT = re.compile(
    r"https?://\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?\d[\s().-]*){7,}|"
    r"\b(?:bearer|password|token|secret|api[\s_-]*key)\s*[:= ]\s*\S+",
    re.I,
)


def check(state):
    """Rebuild the provider payload from short, synthetic UI samples."""
    if not isinstance(state, dict) or set(state) - {"fields", "messages"}:
        sys.exit("Use only extracted synthetic fields and messages; never pass a DOM dump.")
    fields = state.get("fields", [])
    messages = state.get("messages", [])
    if not isinstance(fields, list) or not isinstance(messages, list) or len(fields) + len(messages) > 30:
        sys.exit("Provide no more than 30 synthetic fields and messages.")

    def cleaned(text):
        if not isinstance(text, str) or len(text) > 300:
            sys.exit("Synthetic screen values must be strings of at most 300 characters.")
        return PRIVATE_TEXT.sub("[redacted]", text)

    safe_fields = []
    for field in fields:
        if not isinstance(field, dict) or set(field) != {"label", "value"}:
            sys.exit("Each field must contain only a label and value.")
        label = cleaned(field["label"])
        value = cleaned(field["value"])
        if not SENSITIVE_FIELD.search(label):
            safe_fields.append({"label": label, "value": value})
    safe_messages = [cleaned(message) for message in messages]
    if not safe_fields and not safe_messages:
        sys.exit("No shareable synthetic screen data.")
    return {"fields": safe_fields, "messages": safe_messages}


def ask(state, *, share_synthetic=False):
    if not share_synthetic:
        sys.exit("Screen check is off. Explicitly opt in with --share-synthetic for synthetic test data.")
    key = os.environ.get("TYPESAFE_API_KEY")
    if not key:
        # Off is a supported mode: the session runs exactly as it did before.
        sys.exit("TYPESAFE_API_KEY not set — check is off, run the session without it.")
    body = json.dumps(
        {"model": "jev-latest", "state": check(state), "questions": QUESTIONS}
    ).encode()
    req = urllib.request.Request(
        URL,
        data=body,
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return {k: v["noul"] for k, v in json.load(r)["answers"].items()}
    except (urllib.error.URLError, OSError, KeyError, ValueError) as e:
        sys.exit(f"check unavailable ({e}) — log it and continue the session without it.")


def calibrate(path, *, share_synthetic=False):
    """Each line: {"state": {…extracted…}, "rule": "<question id>", "expected": true|false}.
    `expected` is what the session concluded afterwards. A noul is a probability of yes, so
    within a band the share of true cases should match the band. Bands must track, or the
    check does not decide anything."""
    if not share_synthetic:
        sys.exit("Calibration is off. Explicitly opt in with --share-synthetic for synthetic test data.")
    rows = []
    for n, line in enumerate(open(path, encoding="utf-8"), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
            if row["rule"] not in QUESTIONS or not isinstance(row["expected"], bool):
                raise ValueError("invalid rule or label")
            rows.append((check(row["state"]), row["rule"], row["expected"]))
        except (TypeError, ValueError, KeyError, SystemExit):
            sys.exit(f'{path}:{n} — need {{"state":…, "rule":…, "expected": true|false}}')

    # One call answers every rule, and the file repeats a state once per rule.
    # Asking per row paid 3x for the same screen.
    answers = {}
    bands = {}
    for state, rule, expected in rows:
        key = json.dumps(state, sort_keys=True)
        if key not in answers:
            answers[key] = ask(state, share_synthetic=share_synthetic)
        band = round(answers[key][rule], 1)
        yes, n = bands.get(band, (0, 0))
        bands[band] = (yes + expected, n + 1)

    for band in sorted(bands):
        yes, n = bands[band]
        if n < 3:
            flag = "   <-- thin, decides nothing"
        elif abs(band - yes / n) > 0.15:
            flag = "   <-- off"
        else:
            flag = ""
        print(f"claimed {band:.1f}   actual {yes / n:.2f}   n={n}{flag}")
    print(f"\n{sum(n for _, n in bands.values())} labelled screens. "
          "Bands must track within 0.15 before the check decides anything.")


def main():
    args = sys.argv[1:]
    if args[:1] != ["--share-synthetic"]:
        sys.exit("Screen check is off. Explicitly opt in with --share-synthetic for synthetic test data.")
    if len(args) == 3 and args[1] == "calibrate":
        return calibrate(args[2], share_synthetic=True)
    if args[1:] != ["screen"]:
        sys.exit("usage: jev.py --share-synthetic {screen | calibrate <file.jsonl>}")
    print(json.dumps(ask(json.load(sys.stdin), share_synthetic=True), indent=2))


if __name__ == "__main__":
    main()
