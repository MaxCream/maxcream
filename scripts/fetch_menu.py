"""Выгружает меню из iikoCloud API в app/menu.json.
Ключ берётся из переменной окружения IIKO_API_LOGIN (секрет GitHub), в код не попадает."""
import json, os, sys, urllib.request, datetime

BASE = os.environ.get("IIKO_API_URL", "https://api-ru.iiko.services")
LOGIN = os.environ.get("IIKO_API_LOGIN", "").strip()
ORG_NAME = os.environ.get("IIKO_ORG_NAME", "").strip().lower()
if not LOGIN:
    sys.exit("Нет секрета IIKO_API_LOGIN")

def call(path, body, token=None):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", **({"Authorization": "Bearer " + token} if token else {})})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)

token = call("/api/1/access_token", {"apiLogin": LOGIN})["token"]
orgs = call("/api/1/organizations", {"returnAdditionalInfo": False, "includeDisabled": False}, token)["organizations"]
if not orgs:
    sys.exit("Нет организаций для этого ключа")
print("Организации:", ", ".join(o["name"] for o in orgs))
org = next((o for o in orgs if ORG_NAME and ORG_NAME in o["name"].lower()), orgs[0])
print("Берём меню:", org["name"])

nom = call("/api/1/nomenclature", {"organizationId": org["id"]}, token)
groups = {g["id"]: g for g in nom.get("groups", []) if not g.get("isDeleted") and not g.get("isGroupModifier")}

def visible(g):
    while g:
        if not g.get("isIncludedInMenu", True):
            return False
        g = groups.get(g.get("parentGroup"))
    return True

def top(gid):
    g = groups.get(gid)
    while g and g.get("parentGroup") in groups:
        g = groups[g["parentGroup"]]
    return g

cats = {}
for p in nom.get("products", []):
    if p.get("isDeleted") or p.get("type") not in ("Dish", "Goods"):
        continue
    gid = p.get("parentGroup") or p.get("groupId")
    g = groups.get(gid)
    if not g or not visible(g):
        continue
    price = None
    for sp in p.get("sizePrices") or []:
        pr = sp.get("price") or {}
        if pr.get("isIncludedInMenu", True) and pr.get("currentPrice") is not None:
            price = pr["currentPrice"]; break
    if not price:
        continue
    t = top(gid)
    key = (t["name"] if t else "Меню", g["name"])
    cats.setdefault(key, {"kitchen": key[0], "name": key[1], "order": g.get("order", 0), "items": []})
    cats[key]["items"].append({
        "name": p["name"].strip(),
        "desc": (p.get("description") or "").strip()[:200],
        "price": round(price),
        "img": (p.get("imageLinks") or [None])[0],
        "order": p.get("order", 0),
    })

out = sorted(cats.values(), key=lambda c: (c["kitchen"], c["order"], c["name"]))
for c in out:
    c["items"].sort(key=lambda i: (i["order"], i["name"]))
    for i in c["items"]:
        i.pop("order", None)
    c.pop("order", None)

os.makedirs("app", exist_ok=True)
with open("app/menu.json", "w", encoding="utf-8") as f:
    json.dump({"updated": datetime.datetime.utcnow().isoformat(timespec="minutes") + "Z", "org": org["name"], "categories": out}, f, ensure_ascii=False, indent=1)
print(f"Готово: {len(out)} категорий, {sum(len(c['items']) for c in out)} блюд")
