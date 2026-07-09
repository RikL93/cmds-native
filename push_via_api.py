import base64
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib import request, error

OWNER = "RikL93"
REPO = "CMDS_platform"
BRANCH = "test"
PREFIX = "expo"
API = f"https://api.github.com/repos/{OWNER}/{REPO}"
TOKEN = os.environ["GITHUB_PERSONAL_ACCESS_TOKEN"]


def call(method, path, body=None, retries=8):
    url = f"{API}{path}"
    data = json.dumps(body).encode() if body is not None else None
    for attempt in range(retries):
        req = request.Request(url, data=data, method=method)
        req.add_header("Authorization", f"Bearer {TOKEN}")
        req.add_header("Content-Type", "application/json")
        try:
            with request.urlopen(req) as resp:
                return json.loads(resp.read())
        except error.HTTPError as e:
            body_text = e.read().decode()
            if e.code in (403, 429) and attempt < retries - 1:
                time.sleep(15 * (attempt + 1))
                continue
            return {"error": True, "status": e.code, "body": body_text}


def list_files():
    out = subprocess.check_output(["git", "ls-files"]).decode().splitlines()
    return [f for f in out if not f.startswith("attached_assets/")]


def ls_files_stat(path):
    out = subprocess.check_output(["git", "ls-files", "-s", "--", path]).decode().strip()
    mode, sha = out.split()[0], out.split()[1]
    return mode, sha


def upload_blob(path):
    mode, sha = ls_files_stat(path)
    content = subprocess.check_output(["git", "cat-file", "blob", sha])
    b64 = base64.b64encode(content).decode()
    resp = call("POST", "/git/blobs", {"content": b64, "encoding": "base64"})
    if resp.get("error") or "sha" not in resp:
        raise RuntimeError(f"Blob upload failed for {path}: {resp}")
    return path, mode, resp["sha"]


def main():
    print(">>> Ophalen huidige branch-status...")
    ref_resp = call("GET", f"/git/ref/heads/{BRANCH}")
    parent_sha = None
    base_tree = None
    if not ref_resp.get("error"):
        parent_sha = ref_resp["object"]["sha"]
        commit_resp = call("GET", f"/git/commits/{parent_sha}")
        base_tree = commit_resp["tree"]["sha"]
    print(f"PARENT_SHA={parent_sha}")
    print(f"BASE_TREE={base_tree}")

    files = list_files()
    total = len(files)
    print(f">>> {total} bestanden uploaden als blobs (parallel)...")

    entries = []
    done = 0
    with ThreadPoolExecutor(max_workers=3) as ex:
        futures = {ex.submit(upload_blob, f): f for f in files}
        for fut in as_completed(futures):
            path, mode, blob_sha = fut.result()
            entries.append({
                "path": f"{PREFIX}/{path}",
                "mode": mode,
                "type": "blob",
                "sha": blob_sha,
            })
            done += 1
            if done % 20 == 0 or done == total:
                print(f"  [{done}/{total}]")

    print(">>> Tree aanmaken...")
    tree_body = {"tree": entries}
    if base_tree:
        tree_body["base_tree"] = base_tree
    tree_resp = call("POST", "/git/trees", tree_body)
    if tree_resp.get("error") or "sha" not in tree_resp:
        print("FOUT bij tree aanmaken:", tree_resp)
        sys.exit(1)
    new_tree_sha = tree_resp["sha"]
    print(f"NEW_TREE_SHA={new_tree_sha}")

    print(">>> Commit aanmaken...")
    commit_body = {
        "message": "Sync expo/ map vanuit Replit",
        "tree": new_tree_sha,
        "parents": [parent_sha] if parent_sha else [],
    }
    commit_resp = call("POST", "/git/commits", commit_body)
    if commit_resp.get("error") or "sha" not in commit_resp:
        print("FOUT bij commit aanmaken:", commit_resp)
        sys.exit(1)
    new_commit_sha = commit_resp["sha"]
    print(f"NEW_COMMIT_SHA={new_commit_sha}")

    print(">>> Branch-ref bijwerken...")
    if parent_sha:
        update_resp = call("PATCH", f"/git/refs/heads/{BRANCH}", {"sha": new_commit_sha, "force": True})
    else:
        update_resp = call("POST", "/git/refs", {"ref": f"refs/heads/{BRANCH}", "sha": new_commit_sha})
    print("Resultaat:", update_resp.get("ref", update_resp))

    print(f">>> Klaar! Gepusht naar https://github.com/{OWNER}/{REPO}/tree/{BRANCH}/{PREFIX}")


if __name__ == "__main__":
    main()
