"""Playwright smoke: cards render, no pageerror, alerts button present,
palette hide-race fixed, service worker registers. Serves the repo on a port."""
import subprocess, time, sys
from playwright.sync_api import sync_playwright

ROOT = '/home/michiel/web-projects/NodeDeck'
PORT = 8791
srv = subprocess.Popen(['python3', '-m', 'http.server', str(PORT)], cwd=ROOT,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1.0)
errors = []
try:
    with sync_playwright() as p:
        b = p.chromium.launch()
        page = b.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(f'http://127.0.0.1:{PORT}/index.html', wait_until='domcontentloaded')
        page.wait_for_timeout(2500)

        cards = page.locator('.card').count()
        alerts_btn = page.locator('#alerts-open').count()

        # Palette race: open -> close (schedules 240ms hide) -> re-open (must cancel),
        # all in one synchronous JS tick so the gap is definitely < 240ms.
        page.evaluate("""() => {
            const btn = document.getElementById('pal-open');
            btn.click(); btn.click(); btn.click();
        }""")
        page.wait_for_timeout(400)  # longer than the 240ms hide timer
        pal_hidden = page.eval_on_selector('#pal', 'el => el.hidden')
        pal_open = page.eval_on_selector('#pal', 'el => el.classList.contains("is-open")')

        # Service worker registration (informational; needs the load event).
        page.wait_for_timeout(1200)
        try:
            sw = page.evaluate('navigator.serviceWorker.getRegistrations().then(r => r.length)')
        except Exception as e:
            sw = f'err:{e}'

        b.close()
finally:
    srv.terminate()

print(f'cards={cards}')
print(f'alerts_btn={alerts_btn}')
print(f'pal_hidden={pal_hidden} pal_open={pal_open}')
print(f'sw_regs={sw}')
print(f'pageerrors={errors}')

ok = (cards > 0 and alerts_btn == 1 and pal_hidden is False and pal_open is True and not errors)
print('SMOKE', 'PASS' if ok else 'FAIL')
sys.exit(0 if ok else 1)