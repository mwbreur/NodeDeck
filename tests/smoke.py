"""Playwright smoke: cards render, no pageerror, alerts button present,
admin panel opens/closes, palette hide-race fixed, service worker registers.
Serves the repo on a port. Every non-local request is intercepted and stubbed,
so service probes and GitHub API calls are deterministic — no live homelab,
no external services, no API tokens needed (issue #11 constraint)."""
import re
import subprocess, time, sys
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = str(Path(__file__).resolve().parent.parent)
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

        # Deterministic: stub every non-local request (service probes, GitHub API).
        def handle(route):
            if route.request.url.startswith(f'http://127.0.0.1:{PORT}'):
                route.continue_()
            else:
                route.fulfill(status=200, content_type='application/json', body=b'{}')
        page.route('**/*', handle)

        page.goto(f'http://127.0.0.1:{PORT}/index.html', wait_until='domcontentloaded')
        page.wait_for_timeout(2500)

        cards = page.locator('.card').count()
        services = page.locator('#card-grid .card').count()
        alerts_btn = page.locator('#alerts-open').count()
        # Header service count must equal the number of cards (regression: the
        # header once showed "28 services" for 14 cards because statusState was
        # seeded and probed under two different key schemes).
        service_count_text = page.eval_on_selector('#service-count', 'el => el.textContent')
        m = re.match(r'\s*(\d+)', service_count_text)
        header_total = int(m.group(1)) if m else -1

        # Admin panel: opens on click, closes on Escape (issue #11: admin open/close).
        # Run BEFORE the palette race: an open palette leaves #pal-scrim covering
        # the page, which would intercept real pointer clicks.
        page.click('#admin-open')
        admin_open_hidden = page.eval_on_selector('#admin-modal', 'el => el.hidden')
        page.keyboard.press('Escape')
        page.wait_for_timeout(350)  # closeAdmin may animate before hiding
        admin_closed_hidden = page.eval_on_selector('#admin-modal', 'el => el.hidden')

        # Integrations tab (issue #7): tab exists, panel unhides and renders one
        # row per manifest integration. Reopen admin (the Escape above closed it).
        page.click('#admin-open')
        page.click('.admin-tab[data-tab="integrations"]')
        int_rows = page.locator('.int-row').count()
        int_panel_hidden = page.eval_on_selector('#admin-panel-integrations', 'el => el.hidden')
        page.keyboard.press('Escape')
        page.wait_for_timeout(350)

        # Palette race: open -> close (schedules 240ms hide) -> re-open (must cancel),
        # all in one synchronous JS tick so the gap is definitely < 240ms.
        # JS clicks via evaluate bypass any scrim pointer-interception.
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

        ok = (cards > 0 and alerts_btn == 1
              and header_total == services
              and admin_open_hidden is False and admin_closed_hidden is True
              and int_rows > 0 and int_panel_hidden is False
              and pal_hidden is False and pal_open is True
              and not errors)
        if not ok:
            page.screenshot(path=str(Path(ROOT, 'smoke-fail.png')))
        b.close()
finally:
    srv.terminate()

print(f'cards={cards}')
print(f'services={services}')
print(f'header_total={header_total} service_count="{service_count_text}"')
print(f'alerts_btn={alerts_btn}')
print(f'admin_open_hidden={admin_open_hidden} admin_closed_hidden={admin_closed_hidden}')
print(f'int_rows={int_rows} int_panel_hidden={int_panel_hidden}')
print(f'pal_hidden={pal_hidden} pal_open={pal_open}')
print(f'sw_regs={sw}')
print(f'pageerrors={errors}')
print('SMOKE', 'PASS' if ok else 'FAIL')
sys.exit(0 if ok else 1)