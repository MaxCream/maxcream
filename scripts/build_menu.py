"""Собирает меню приложения по разделам Rucola / Katana / Max Cream / Бар.
Позиции, разделы, описания и фото берутся из текущего гостевого меню ресторана,
цены — из iiko (app/menu.json после выгрузки), если блюдо там найдено.
Фото скачиваются в app/img/, чтобы не зависеть от чужого сервера."""
import json, os, re, hashlib, io, urllib.request, datetime

LOCATION = "d41e9cf9-ccdf-4632-92ef-f9d6c547ce21"
SRC = f"https://guest-menu.loyaltering.online/api/location-menu/{LOCATION}"
BRAND = [("япон", "Katana"), ("европ", "Rucola"), ("морож", "Max Cream"), ("десерт", "Max Cream"), ("бар", "Бар")]
ORDER = ["Rucola", "Katana", "Max Cream", "Бар"]

def get(url, binary=False):
    req = urllib.request.Request(url, headers={"User-Agent": "maxcream-menu/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        data = r.read()
    return data if binary else json.loads(data.decode("utf-8"))

norm = lambda s: re.sub(r"\s+", " ", (s or "").strip().lower().replace("ё", "е"))

# цены из iiko, если выгрузка уже была
iiko = {}
try:
    with open("app/menu.json", encoding="utf-8") as f:
        old = json.load(f)
    if old.get("source") == "iikoServer":
        for c in old["categories"]:
            for i in c["items"]:
                iiko[norm(i["name"])] = i["price"]
except Exception:
    pass
print("Цен из iiko:", len(iiko))

data = get(SRC)
sections = {s["id"]: s for s in data["menu"]["sections"]}

def brand_of(section_name):
    n = norm(section_name)
    for key, b in BRAND:
        if key in n:
            return b
    return section_name

os.makedirs("app/img", exist_ok=True)
try:
    from PIL import Image
except ImportError:
    Image = None

def save_img(url):
    if not url or not url.startswith("https://"):
        return None
    name = hashlib.sha1(url.encode()).hexdigest()[:16] + (".webp" if Image else os.path.splitext(url.split("?")[0])[1][:5] or ".jpg")
    path = f"app/img/{name}"
    if not os.path.exists(path):
        try:
            raw = get(url, binary=True)
            if Image:
                im = Image.open(io.BytesIO(raw)).convert("RGB")
                im.thumbnail((480, 480))
                im.save(path, "WEBP", quality=78)
            else:
                open(path, "wb").write(raw)
        except Exception as e:
            print("Фото не скачалось:", url[:80], e)
            return None
    return "img/" + name

cats, used_prices = [], 0
for c in sorted(data["menu"]["categories"], key=lambda x: (x.get("sortOrder") or 0)):
    sec = sections.get(c.get("menuSectionId"))
    if not sec:
        continue
    items = []
    for it in c.get("items") or []:
        if it.get("active") is False:
            continue
        price = None
        if norm(it["name"]) in iiko:
            price = iiko[norm(it["name"])]; used_prices += 1
        else:
            for p in it.get("prices") or []:
                try:
                    price = round(float(p["price"])); break
                except Exception:
                    pass
        desc = it.get("description") or next((t.get("description") for t in it.get("translations") or [] if t.get("lang") == "RU"), "") or ""
        items.append({"name": it["name"].strip(), "desc": desc.strip()[:200], "price": price or 0, "img": save_img(it.get("image"))})
    if items:
        cname = c["name"].strip()
        if cname.isupper():
            cname = cname.capitalize()
        cats.append({"kitchen": brand_of(sec["name"]), "name": cname, "sec_order": sec.get("sortOrder") or 0, "items": items})

cats.sort(key=lambda c: (ORDER.index(c["kitchen"]) if c["kitchen"] in ORDER else 99))
for c in cats:
    c.pop("sec_order", None)
with open("app/menu.json", "w", encoding="utf-8") as f:
    json.dump({"updated": datetime.datetime.utcnow().isoformat(timespec="minutes") + "Z", "source": "guest-menu+iiko",
               "categories": cats}, f, ensure_ascii=False, indent=1)
from collections import Counter
cnt = Counter()
for c in cats:
    cnt[c["kitchen"]] += len(c["items"])
print("Разделы:", dict(cnt))
print(f"Всего {sum(cnt.values())} блюд, фото у {sum(1 for c in cats for i in c['items'] if i['img'])}, цен из iiko: {used_prices}")
