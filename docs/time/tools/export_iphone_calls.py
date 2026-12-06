"""
Export your iPhone call history to a CSV file that TimeTrack can import.

It reads the newest iPhone backup on this Windows PC (made with the Apple Devices
app or iTunes). Apple only puts call history in ENCRYPTED backups, so turn on
"Encrypt local backup" before backing up, and have that password ready.

Usage (Command Prompt):
    py -m pip install iphone_backup_decrypt      (once)
    py export_iphone_calls.py                    (finds the newest backup, asks for the password)
    py export_iphone_calls.py --backup "C:\\path\\to\\backup\\folder" --out calls.csv

Nothing is sent anywhere: the script only reads the backup and writes one CSV file.
"""
import argparse
import csv
import datetime as dt
import getpass
import os
import plistlib
import shutil
import sqlite3
import sys
import tempfile

CALL_DB = "Library/CallHistoryDB/CallHistory.storedata"
APPLE_EPOCH = dt.datetime(2001, 1, 1, tzinfo=dt.timezone.utc)


def backup_roots():
    roots = []
    appdata = os.environ.get("APPDATA")
    home = os.path.expanduser("~")
    if appdata:
        roots.append(os.path.join(appdata, "Apple Computer", "MobileSync", "Backup"))  # iTunes from apple.com
    roots.append(os.path.join(home, "Apple", "MobileSync", "Backup"))                  # Apple Devices / Store iTunes
    roots.append(os.path.join(home, "Library", "Application Support", "MobileSync", "Backup"))  # macOS
    return roots


def find_backups():
    found = []
    for root in backup_roots():
        if not os.path.isdir(root):
            continue
        for name in os.listdir(root):
            path = os.path.join(root, name)
            if os.path.isfile(os.path.join(path, "Manifest.plist")):
                found.append(path)
    return sorted(found, key=lambda p: os.path.getmtime(os.path.join(p, "Manifest.plist")), reverse=True)


def describe(path):
    info = {}
    try:
        with open(os.path.join(path, "Info.plist"), "rb") as f:
            info = plistlib.load(f)
    except Exception:
        pass
    when = info.get("Last Backup Date")
    when = when.strftime("%Y-%m-%d %H:%M") if hasattr(when, "strftime") else "unknown date"
    model = f' ({info["Product Type"]})' if info.get("Product Type") else ""
    return f'{info.get("Device Name", "iPhone")}{model}, backed up {when}'


def is_encrypted(path):
    with open(os.path.join(path, "Manifest.plist"), "rb") as f:
        return bool(plistlib.load(f).get("IsEncrypted"))


def extract_unencrypted(path, out_dir):
    db = sqlite3.connect(os.path.join(path, "Manifest.db"))
    rows = db.execute(
        "SELECT fileID, relativePath FROM Files WHERE domain = 'HomeDomain' AND relativePath LIKE ?",
        (CALL_DB + "%",),
    ).fetchall()
    db.close()
    for file_id, rel in rows:
        src = os.path.join(path, file_id[:2], file_id)
        if os.path.isfile(src):
            shutil.copy(src, os.path.join(out_dir, os.path.basename(rel)))
    return os.path.join(out_dir, os.path.basename(CALL_DB))


def extract_encrypted(path, out_dir, password):
    try:
        from iphone_backup_decrypt import EncryptedBackup
    except ImportError:
        sys.exit("Missing a helper package. Run this once, then try again:\n    py -m pip install iphone_backup_decrypt")
    backup = EncryptedBackup(backup_directory=path, passphrase=password)
    # The main file, plus its write-ahead log if present (it can hold the newest calls).
    for suffix in ("", "-wal"):
        try:
            data = backup.extract_file_as_bytes(CALL_DB + suffix, domain_like="HomeDomain")
        except FileNotFoundError:
            if suffix == "":
                raise
            continue
        with open(os.path.join(out_dir, os.path.basename(CALL_DB) + suffix), "wb") as f:
            f.write(data)
    return os.path.join(out_dir, os.path.basename(CALL_DB))


def service_name(provider, call_type):
    p = (provider or "").lower()
    if "whatsapp" in p:
        return "WhatsApp"
    if "facetime" in p or call_type in (8, 16):
        return "FaceTime"
    if p in ("", "com.apple.telephony"):
        return "Phone"
    return provider.split(".")[-1].capitalize()


def read_calls(db_path):
    db = sqlite3.connect(db_path)
    cols = {r[1].upper() for r in db.execute("PRAGMA table_info(ZCALLRECORD)")}
    if not cols:
        sys.exit("The call history database in this backup has no calls table. Is it an iPhone backup?")
    pick = lambda name: name if name in cols else "NULL"
    q = (f"SELECT ZDATE, ZDURATION, {pick('ZORIGINATED')}, {pick('ZANSWERED')}, {pick('ZADDRESS')}, "
         f"{pick('ZNAME')}, {pick('ZSERVICE_PROVIDER')}, {pick('ZCALLTYPE')} FROM ZCALLRECORD ORDER BY ZDATE")
    calls = []
    for date, dur, orig, answered, addr, name, provider, ctype in db.execute(q):
        if date is None:
            continue
        start = (APPLE_EPOCH + dt.timedelta(seconds=float(date))).astimezone()
        if isinstance(addr, bytes):
            addr = addr.decode("utf-8", "replace")
        calls.append({
            "start": start.isoformat(timespec="seconds"),
            "duration_sec": round(float(dur or 0)),
            "direction": "outgoing" if orig == 1 else "incoming",
            "answered": "yes" if (answered == 1 or orig == 1) and (dur or 0) > 0 else "no",
            "number": addr or "",
            "name": name or "",
            "service": service_name(provider, ctype),
        })
    db.close()
    return calls


def main():
    ap = argparse.ArgumentParser(description="Export iPhone call history from a local backup to CSV for TimeTrack.")
    ap.add_argument("--backup", help="Backup folder (default: the newest one on this PC)")
    ap.add_argument("--out", help="Output CSV (default: iphone_calls.csv on your Desktop)")
    ap.add_argument("--password", help="Backup password (default: you are asked for it)")
    args = ap.parse_args()

    if args.backup:
        path = args.backup
    else:
        backups = find_backups()
        if not backups:
            sys.exit("No iPhone backup found on this PC.\nBack up your iPhone with the Apple Devices app first "
                     "(tick 'Encrypt local backup'), then run this again.")
        path = backups[0]
        if len(backups) > 1:
            print(f"Found {len(backups)} backups; using the newest.")
    print("Backup:", describe(path))

    desktop = os.path.join(os.path.expanduser("~"), "Desktop")
    out = args.out or os.path.join(desktop if os.path.isdir(desktop) else os.getcwd(), "iphone_calls.csv")

    tmp = tempfile.mkdtemp(prefix="timetrack_")
    try:
        if is_encrypted(path):
            password = args.password or getpass.getpass("Backup password (typing is hidden): ")
            try:
                db_path = extract_encrypted(path, tmp, password)
            except FileNotFoundError:
                sys.exit("This backup has no call history in it.")
            except Exception as e:
                if "passphrase" in type(e).__name__.lower() or "passphrase" in str(e).lower():
                    sys.exit("That password is not right for this backup. Try again.")
                raise
        else:
            db_path = extract_unencrypted(path, tmp)
            if not os.path.isfile(db_path):
                sys.exit("This backup is not encrypted, and Apple leaves call history out of unencrypted backups.\n"
                         "In the Apple Devices app tick 'Encrypt local backup', click 'Back Up Now', then run this again.")
        calls = read_calls(db_path)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    with open(out, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=["start", "duration_sec", "direction", "answered", "number", "name", "service"])
        w.writeheader()
        w.writerows(calls)

    talked = sum(c["duration_sec"] for c in calls)
    first = calls[0]["start"][:10] if calls else "-"
    last = calls[-1]["start"][:10] if calls else "-"
    print(f"Saved {len(calls)} calls ({first} to {last}, {talked / 3600:.1f} hours of talking) to:\n  {out}")
    print("Now get this file onto your iPhone and import it in TimeTrack (Import tab).")


if __name__ == "__main__":
    main()
