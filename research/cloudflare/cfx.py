# Camoufox (patched Firefox) against the same sites. Usage: python cfx.py <headless:0|1> url...
import json
import os
import re
import sys
import time

from camoufox.sync_api import Camoufox

headless = sys.argv[1] == "1"
urls = sys.argv[2:]
CHALLENGE = re.compile(r"just a moment|один момент|performing security|verifying you are human", re.I)

with Camoufox(headless=headless, humanize=True, disable_coop=True, os="linux", locale="ru-RU") as browser:
    page = browser.new_page()
    print(json.dumps({"ua": page.evaluate("navigator.userAgent"), "webdriver": page.evaluate("navigator.webdriver")}))
    for url in urls:
        started = time.time()
        result = {"config": "camoufox-" + ("headless" if headless else "headed"), "url": url}
        response = page.goto(url, wait_until="domcontentloaded", timeout=45000)
        result["firstStatus"] = response.status if response else None
        clicked = False
        while True:
            page.wait_for_timeout(2000)
            title = page.title()
            if not CHALLENGE.search(title):
                result["passed"] = True
                break
            if not clicked and time.time() - started > 10 and not os.environ.get("NOCLICK"):
                frame = next((f for f in page.frames if "challenges.cloudflare.com" in f.url), None)
                box = frame.frame_element().bounding_box() if frame else None
                if box:
                    page.mouse.click(box["x"] + 22, box["y"] + box["height"] / 2)
                    clicked = True
                    result["clicked"] = True
            if time.time() - started > 45:
                result["passed"] = False
                break
        result["title"] = page.title()
        result["seconds"] = round(time.time() - started)
        page.screenshot(path=f"shots/{result['config']}-{url.split('/')[2]}.png")
        print(json.dumps(result, ensure_ascii=False))
    if os.environ.get("HOLD"): page.wait_for_timeout(15000)
