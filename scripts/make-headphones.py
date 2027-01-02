#!/usr/bin/env python3
"""Makes src/data/headphones.txt from AutoEq's results (Settings -> Audio ->
Sound enhancement -> Headphones).

    git clone --filter=blob:none --no-checkout --depth 1 https://github.com/jaakkopasanen/AutoEq.git
    python3 scripts/make-headphones.py AutoEq

One line a model: its name, a tab, then its filters separated by spaces. A
filter is its kind (p peaking, l low shelf, h high shelf), its frequency (Hz),
its gain (tenths of a dB) and its Q (hundredths), separated by commas.
For each model AutoEq's recommended measurement is taken (results/README.md).
AutoEq is MIT licensed: see src/data/headphones.LICENSE.
"""
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

repo = Path(sys.argv[1])
out = Path(__file__).resolve().parent.parent / "src" / "data" / "headphones.txt"
# A correction stronger than this is a doubtful measurement (or a headphone
# no correction saves), and would leave the music very quiet.
MAX_GAIN = 120
KINDS = {"PK": "p", "LSC": "l", "HSC": "h"}
# The same earphones at each step of their own volume: one entry is enough.
STEPS = re.compile(r"\(\d+ ?dB\b", re.I)


def git(*args: str) -> str:
    return subprocess.run(["git", "-c", "core.quotepath=off", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout


chosen: dict[str, str] = {}
for name, link in re.findall(r"^- \[(.+?)\]\(\./(.+)\)\s*$", git("show", "HEAD:results/README.md"), re.M):
    if not STEPS.search(name):
        folder = urllib.parse.unquote(link)
        chosen[name] = f"results/{folder}/{folder.rsplit('/', 1)[-1]} ParametricEQ.txt"

ids = {}
for entry in git("ls-tree", "-r", "-z", "HEAD", "results/").split("\0"):
    if entry.endswith("ParametricEQ.txt"):
        info, path = entry.split("\t", 1)
        ids[path] = info.split()[2]
wanted = {n: ids[p] for n, p in chosen.items() if p in ids}
missing = len(chosen) - len(wanted)
# All of them in one request (a partial clone has no file contents yet, and
# asks for them one by one otherwise).
blobs = "\n".join(sorted(set(wanted.values()))) + "\n"
subprocess.run(["git", "-C", str(repo), "-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "origin", "--no-tags", "--no-write-fetch-head", "--filter=blob:none", "--stdin"], input=blobs.encode(), check=True)
batch = subprocess.run(["git", "-C", str(repo), "cat-file", "--batch"], input=blobs.encode(), check=True, capture_output=True).stdout
texts, at = {}, 0
while at < len(batch):
    head = batch.index(b"\n", at)
    oid, _, size = batch[at:head].decode().split()
    texts[oid] = batch[head + 1 : head + 1 + int(size)].decode()
    at = head + 1 + int(size) + 1

lines: dict[str, str] = {}
for name, oid in wanted.items():
    filters = []
    for kind, f, g, q in re.findall(r"^Filter \d+: ON (\w+) Fc ([\d.]+) Hz Gain (-?[\d.]+) dB Q ([\d.]+)", texts[oid], re.M):
        gain = round(float(g) * 10)
        if gain:
            filters.append(f"{KINDS[kind]}{round(float(f))},{gain},{round(float(q) * 100)}")
    weak = any(abs(int(f.split(",")[1])) > MAX_GAIN for f in filters)
    clean = re.sub(r"[\s\u200b]+", " ", name).strip()
    # "Apple AirPods Pro2" and "Apple Airpods Pro 2" are one model: the first stays.
    key = re.sub(r"[^\w+]", "", clean.casefold()).replace("_", "")
    if filters and len(filters) <= 10 and not weak and key not in lines:
        lines[key] = f"{clean}\t{' '.join(filters)}"

text = "\n".join(sorted(lines.values(), key=str.casefold)) + "\n"
out.write_text(text, encoding="utf-8")
print(f"{len(lines)} models, {len(text.encode()) // 1024} KB; {missing} without a result")
