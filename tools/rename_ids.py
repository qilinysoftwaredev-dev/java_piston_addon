"""Rename the custom: and javapistons: namespaces to java_pistons:. Run once, then commit."""
import json
import re
from pathlib import Path

root = Path(__file__).resolve().parent.parent
pattern = re.compile(rb"\b(?:custom|javapistons):")

files = [root / "README.md"]
for folder in ("CustomPiston_BP", "CustomPiston_RP", "tests"):
    files += (root / folder).rglob("*")

changed = 0
for path in files:
    if not path.is_file() or path.suffix not in {".js", ".mjs", ".json", ".lang", ".md"}:
        continue
    old = path.read_bytes()
    new = pattern.sub(b"java_pistons:", old)
    if path.name == "manifest.json":
        new = new.replace(b"[1, 1, 0]", b"[1, 2, 0]")
    if new != old:
        if path.suffix == ".json":
            json.loads(new.decode("utf-8-sig"))
        path.write_bytes(new)
        changed += 1
        print("updated", path.relative_to(root))

print(changed, "files updated")
