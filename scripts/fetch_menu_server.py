"""Выгружает меню из iikoServer (iikoOffice) в app/menu.json.
Данные входа берутся из секретов GitHub: IIKO_URL, IIKO_LOGIN, IIKO_PASS. В код не попадают."""
import json, os, sys, hashlib, ssl, urllib.request, urllib.parse, datetime

URL = os.environ.get("IIKO_URL", "").strip().rstrip("/")
LOGIN = os.environ.get("IIKO_LOGIN", "").strip()
PASS = os.environ.get("IIKO_PASS", "")
if not (URL and LOGIN and PASS):
    sys.exit("Нужны секреты IIKO_URL, IIKO_LOGIN и IIKO_PASS")
if not URL.endswith("/resto"):
    URL = URL.split("/resto")[0] + "/resto"
ctx = ssl.create_default_context()

import urllib.error
print("Сервер:", URL.split("//")[-1].split("/")[0])

def get(path, **params):
    q = urllib.parse.urlencode(params)
    try:
        with urllib.request.urlopen(urllib.request.Request(f"{URL}{path}?{q}", headers={"User-Agent": "maxcream-menu/1.0"}), timeout=90, context=ctx) as r:
            return r.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:400].replace(LOGIN, "***")
        sys.exit(f"Шаг {path}: HTTP {e.code}. Ответ сервера iiko: {body or '(пусто)'}")
    except urllib.error.URLError as e:
        sys.exit(f"Шаг {path}: не удалось подключиться к серверу ({e.reason})")

key = get("/api/auth", login=LOGIN, **{"pass": hashlib.sha1(PASS.encode()).hexdigest()}).strip()
try:
    groups = {g["id"]: g for g in json.loads(get("/api/v2/entities/products/group/list", key=key)) if not g.get("deleted")}
    products = json.loads(get("/api/v2/entities/products/list", key=key))
finally:
    try:
        get("/api/logout", key=key)  # освобождаем лицензию
    except Exception:
        pass

def path_of(gid):
    names = []
    g = groups.get(gid)
    while g:
        names.append(g)
        g = groups.get(g.get("parent"))
    return list(reversed(names))

cats = {}
for p in products:
    if p.get("deleted") or str(p.get("type", "")).upper() not in ("DISH", "GOODS"):
        continue
    if p.get("defaultIncludedInMenu") is False:
        continue
    price = p.get("defaultSalePrice")
    if not price:
        continue
    chain = path_of(p.get("parent"))
    if not chain:
        continue
    kitchen, cat = chain[0]["name"].strip(), chain[-1]["name"].strip()
    key2 = (kitchen, cat)
    cats.setdefault(key2, {"kitchen": kitchen, "name": cat, "items": []})
    cats[key2]["items"].append({"name": p["name"].strip(), "desc": (p.get("description") or "").strip()[:200], "price": round(float(price)), "img": None})

out = sorted(cats.values(), key=lambda c: (c["kitchen"], c["name"]))
for c in out:
    c["items"].sort(key=lambda i: i["name"])
os.makedirs("app", exist_ok=True)
with open("app/menu.json", "w", encoding="utf-8") as f:
    json.dump({"updated": datetime.datetime.utcnow().isoformat(timespec="minutes") + "Z", "source": "iikoServer", "categories": out}, f, ensure_ascii=False, indent=1)
print("Разделы верхнего уровня:", ", ".join(sorted({c['kitchen'] for c in out})))
print(f"Готово: {len(out)} категорий, {sum(len(c['items']) for c in out)} блюд")
