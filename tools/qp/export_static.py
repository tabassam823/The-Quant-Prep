"""Export the Quant Prep vault and web dashboard as a static site for GitHub Pages.

Usage:
    python3 -m tools.qp.export_static [--out dist] [--tracks quant-trader] [--hours 12]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
from pathlib import Path

from .server import FILE_EXTS
from .state import MASTERY_LABELS
from .vault import TIERS, TRACK_ABBR, TRACK_LABELS, TRACKS, Note, Vault, load_vault

WEB_DIR = Path(__file__).with_name("web")
SKIP_ASSET_DIRS = {
    ".git",
    "_archive",
    "tools",
    "build",
    "dist",
    "private",
    ".venv",
    ".obsidian",
    ".github",
    "__pycache__",
    ".ipynb_checkpoints",
    "node_modules",
}
ASSET_EXTS = FILE_EXTS - {".md"}


def _safe_body_filename(note_id: str, used: set[str]) -> str:
    stem = re.sub(r"[^A-Za-z0-9._-]", "__", note_id) or "note"
    candidate = f"{stem}.json"
    idx = 2
    while candidate in used:
        candidate = f"{stem}_{idx}.json"
        idx += 1
    used.add(candidate)
    return candidate


def _note_meta_row(note: Note, body_file: str) -> dict:
    return {
        "id": note.id,
        "path": note.path.as_posix(),
        "section": note.section,
        "order": note.order,
        "title": note.title,
        "type": note.type,
        "tier": note.tier,
        "status": note.status,
        "tracks": note.tracks,
        "est_hours": note.est_hours,
        "prereqs": note.prereqs,
        "trackable": note.trackable,
        "firm_type": note.meta.get("firm_type"),
        "focus": list(note.meta.get("focus") or []),
        "card_ids": [c.id for c in note.cards],
        "body_file": body_file,
    }


def _copy_static_files(repo_root: Path, files_dir: Path) -> int:
    count = 0
    for dirpath, dirnames, filenames in os.walk(repo_root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_ASSET_DIRS)
        rel_dir = Path(dirpath).relative_to(repo_root)
        if any(part in SKIP_ASSET_DIRS for part in rel_dir.parts):
            continue
        for fname in sorted(filenames):
            src = Path(dirpath) / fname
            if src.suffix.lower() not in ASSET_EXTS:
                continue
            dst = files_dir / rel_dir / fname
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            count += 1
    return count


def export_static(
    out_dir: Path,
    tracks: list[str] | None = None,
    hours_per_week: float = 12.0,
    new_cards_per_day: int = 20,
    vault: Vault | None = None,
) -> dict:
    """Build the complete static site in ``out_dir`` and return export counts."""
    v = vault or load_vault()
    target_tracks = tracks or ["quant-trader"]
    for t in target_tracks:
        if t not in TRACKS:
            raise ValueError(f"unknown track {t!r}; expected one of {TRACKS}")
    if not 0 < hours_per_week <= 100:
        raise ValueError("hours_per_week must be in (0, 100]")

    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    data_dir = out_dir / "data"
    notes_dir = data_dir / "notes"
    files_dir = out_dir / "files"
    notes_dir.mkdir(parents=True, exist_ok=True)
    files_dir.mkdir(parents=True, exist_ok=True)

    for asset in ("app.css", "app.js", "static_api.js"):
        shutil.copy2(WEB_DIR / asset, out_dir / asset)

    defaults_json = json.dumps(
        {
            "tracks": target_tracks,
            "hours_per_week": hours_per_week,
            "new_cards_per_day": new_cards_per_day,
        }
    )
    index_html = (WEB_DIR / "index.html").read_text(encoding="utf-8")
    injection = f'  <script>window.QP_STATIC_DEFAULTS = {defaults_json};</script>\n  <script defer src="static_api.js"></script>\n  <script defer src="app.js"></script>'
    marker = '  <script defer src="app.js"></script>'
    if marker not in index_html:
        raise RuntimeError(f"expected {marker!r} in {WEB_DIR / 'index.html'}")
    (out_dir / "index.html").write_text(index_html.replace(marker, injection, 1), encoding="utf-8")
    (out_dir / ".nojekyll").write_text("", encoding="utf-8")

    used_names: set[str] = set()
    notes_payload: dict[str, dict] = {}
    cards_payload: dict[str, dict] = {}
    paths_payload: dict[str, str] = {}

    for nid, note in v.notes.items():
        body_file = _safe_body_filename(nid, used_names)
        notes_payload[nid] = _note_meta_row(note, body_file)
        paths_payload[note.path.as_posix()] = nid
        note_doc = {"id": nid, "meta": note.meta, "body": note.body}
        (notes_dir / body_file).write_text(json.dumps(note_doc, ensure_ascii=False), encoding="utf-8")

    for cid, card in v.cards.items():
        cards_payload[cid] = {
            "id": card.id,
            "prompt": card.prompt,
            "answer": card.answer,
            "note_id": card.note_id,
        }

    sections_payload = [
        {
            "folder": sec.folder,
            "title": sec.title,
            "library": sec.library,
            "private": sec.private,
            "readme": next((n.id for n in sec.notes if n.id == f"moc:{sec.folder}"), None),
            "note_ids": [n.id for n in sec.notes if not n.id.startswith("moc:")],
        }
        for sec in v.sections
    ]

    vault_payload = {
        "tracks": list(TRACKS),
        "track_labels": TRACK_LABELS,
        "track_abbr": TRACK_ABBR,
        "tiers": list(TIERS),
        "mastery_labels": list(MASTERY_LABELS),
        "sections": sections_payload,
        "notes": notes_payload,
        "cards": cards_payload,
        "paths": paths_payload,
    }
    (data_dir / "vault.json").write_text(json.dumps(vault_payload, ensure_ascii=False), encoding="utf-8")

    copied_files = _copy_static_files(v.root.resolve(), files_dir)
    return {
        "notes": len(notes_payload),
        "cards": len(cards_payload),
        "sections": len(sections_payload),
        "files": copied_files,
        "out": str(out_dir),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Export the Quant Prep dashboard as a static site.")
    parser.add_argument("--out", default="dist", help="Output directory (default: dist)")
    parser.add_argument("--tracks", nargs="+", default=["quant-trader"], choices=TRACKS, help="Default profile tracks")
    parser.add_argument("--hours", type=float, default=12.0, help="Default weekly study hours (default: 12)")
    args = parser.parse_args(argv)
    stats = export_static(Path(args.out), tracks=args.tracks, hours_per_week=args.hours)
    print(f"exported static site to {stats['out']}: {stats['notes']} notes, {stats['cards']} cards, {stats['files']} files")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
