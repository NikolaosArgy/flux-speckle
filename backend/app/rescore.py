"""Re-run the geometry metrics over every stored run: `python -m app.rescore`.

Lets a metric change be compared against the whole history instead of only new runs.
"""

from .config import get_settings
from .evaluation import evaluate
from .runs import RunStore


def main() -> None:
    store = RunStore(get_settings().runs_dir)
    for meta in store.list():
        if meta["status"] != "succeeded":
            continue
        rid, files = meta["id"], meta["files"]
        lines = store.read_file(rid, files["lines"]) if files.get("lines") else None
        scores, overlay = evaluate(
            store.read_file(rid, files["viewport"]), store.read_file(rid, files["output"]), lines
        )
        store.write_file(rid, "overlay.png", overlay)
        store.update(rid, scores=scores.as_dict(), files={"overlay": "overlay.png"})
        print(f"{rid} {meta['model']:<18} F1 {scores.edge_f1:.3f}  recall {scores.edge_recall:.3f}")


if __name__ == "__main__":
    main()
