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
        raise RuntimeError(f"Шаг {path}: HTTP {e.code}. Ответ сервера iiko: {body or '(пусто)'}")
    except urllib.error.URLError as e:
        sys.exit(f"Шаг {path}: не удалось подключиться к серверу ({e.reason})")

import xml.etree.ElementTree as ET
try:
    key = get("/api/auth", login=LOGIN, **{"pass": hashlib.sha1(PASS.encode()).hexdigest()}).strip()
except RuntimeError as e:
    sys.exit(str(e))

def xml_items(text):
    root = ET.fromstring(text)
    out = []
    for el in root:
        out.append({c.tag: (c.text or "").strip() for c in el})
    return out

groups, products = {}, []
try:
    try:
        groups = {g["id"]: g for g in json.loads(get("/api/v2/entities/products/group/list", key=key)) if not g.get("deleted")}
        products = json.loads(get("/api/v2/entities/products/list", key=key))
        print("Способ: v2 (полный)")
    except RuntimeError as e:
        print(e)
        print("Пробуем способ только для чтения (v1)...")
        raw = xml_items(get("/api/products", key=key, includeDeleted="false"))
        if raw:
            print("Поля товара в v1:", ", ".join(sorted(raw[0].keys())))
        try:
            gr = xml_items(get("/api/products/groups", key=key))
            groups = {g.get("id"): {"id": g.get("id"), "name": g.get("name", ""), "parent": g.get("parentId") or g.get("parent")} for g in gr}
        except Exception as ge:
            print("Группы через v1 недоступны:", ge)
        for r in raw:
            price = r.get("defaultSalePrice") or r.get("price") or ""
            products.append({
                "name": r.get("name", ""), "description": r.get("description", ""),
                "type": (r.get("productType") or r.get("type") or "").upper(),
                "parent": r.get("parentId") or r.get("parent"),
                "defaultSalePrice": float(price) if price.replace(".", "", 1).isdigit() else 0,
                "deleted": r.get("deleted") == "true",
            })
        print("Способ: v1 (только чтение)")
except RuntimeError as e:
    sys.exit(str(e))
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

SKIP_TOP = ["ЧЕБУРЕЧ", "ДОСТАВКА", "ПОСУД", "СЕРТИФИКАТ", "ПРОЧЕЕ", "ТОВАР", "ТЕСТ", "ШОУ"]
def clean(n):
    return n.strip().lstrip("!").strip().capitalize() if n.strip().isupper() else n.strip().lstrip("!").strip()

cats = {}
for p in products:
    if p.get("deleted") or str(p.get("type", "")).upper() not in ("DISH", "GOODS"):
        continue
    if p.get("defaultIncludedInMenu") is False:
        continue
    price = p.get("defaultSalePrice") or 0
    if not price:
        continue
    chain = path_of(p.get("parent"))
    if chain:
        top_name = chain[0]["name"].strip()
        if any(w in top_name.upper() for w in SKIP_TOP):
            continue
        main = chain[1] if (len(chain) > 2 and "МЕНЮ" in top_name.upper()) else chain[0]
        kitchen, cat = clean(main["name"]), clean(chain[-1]["name"])
    elif groups:
        continue
    else:
        kitchen, cat = "Меню", "Блюда"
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
