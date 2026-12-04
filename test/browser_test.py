#!/usr/bin/env python3
"""Real-browser tests of the director page and the admin page (Chrome via Playwright).
Starts the real server as a separate process with a temporary database."""
import json, os, re, subprocess, sys, tempfile, time, shutil, urllib.request
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PORT = 5099
BASE = f'http://127.0.0.1:{PORT}'
TMP = tempfile.mkdtemp(prefix='pasel-browser-')
DB = os.path.join(TMP, 'b.db')
MAIL = os.path.join(TMP, 'mail.jsonl')
SHOTS = os.path.join(TMP, 'shots')
os.makedirs(SHOTS, exist_ok=True)
ADMIN = 'admin-token-for-browser-tests-123456'
ENV = dict(os.environ, PASEL_ENV='test', PASEL_SECRET='browser-secret-browser-secret-browser-1', PASEL_DB=DB,
           PASEL_MAIL='file', PASEL_MAIL_FILE=MAIL, PORT=str(PORT), HOST='127.0.0.1', PASEL_ADMIN_TOKEN=ADMIN,
           PASEL_CODE_GAP_SECONDS='0')
passed = failed = 0
fails = []

def check(name, cond):
    global passed, failed
    if cond:
        passed += 1
    else:
        failed += 1
        fails.append(name)
        print('  FAIL:', name)

def section(t):
    print('\n' + t)

def cli(*args):
    r = subprocess.run(['node', os.path.join(ROOT, 'pasel-admin.js'), *args, '--json'], env=ENV, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    return json.loads(r.stdout)

def http(method, path, body=None, headers=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={'content-type': 'application/json', **(headers or {})})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read() or b'{}')
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b'{}')

def last_code(email, after=0):
    for _ in range(100):
        if os.path.exists(MAIL):
            lines = [json.loads(l) for l in open(MAIL) if l.strip()]
            lines = [m for m in lines if m['to'] == email]
            if len(lines) > after:
                return re.search(r'(\d{6})', lines[-1]['text']).group(1), len(lines)
        time.sleep(0.05)
    raise RuntimeError('no mail for ' + email)

def sign_in(page, d, mails_before=0):
    page.goto(BASE + '/')
    page.fill('#email', d['email'])
    page.fill('#key', d['key'])
    page.click('button:has-text("Email me a code")')
    page.wait_for_selector('#code')
    code, n = last_code(d['email'], mails_before)
    page.fill('#code', code)
    page.click('button:has-text("Sign in")')
    page.wait_for_selector('h1:has-text("Submissions")')
    return n

server = None
try:
    section('Setting up')
    dirs = [cli('director-add', '--name', n, '--email', e) for n, e in [('Ann Director', 'ann@example.org'), ('Ben Director', 'ben@example.org'), ('Cy Director', 'cy@example.org')]]
    eng = cli('engineer-add', '--name', 'Field Engineer')
    server = subprocess.Popen(['node', os.path.join(ROOT, 'server.js')], env=ENV, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    for _ in range(100):
        try:
            urllib.request.urlopen(BASE + '/healthz'); break
        except Exception:
            time.sleep(0.1)
    full = json.load(open(os.path.join(HERE, 'full-submission.json')))
    st, r1 = http('POST', '/api/submissions', full, {'authorization': 'Bearer ' + eng['key']})
    check('full submission accepted', st == 201)
    sample = json.load(open(os.path.join(HERE, 'sample-submission.json')))
    sample['meta']['title'] = '<img src=x onerror="window.__xss=1"> Irrigation pump <script>window.__xss=2</script>'
    sample['meta']['county'] = '"><svg onload=window.__xss=3>'
    st, r2 = http('POST', '/api/submissions', sample, {'authorization': 'Bearer ' + eng['key']})
    check('hostile-title submission accepted as plain text', st == 201)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'], headless=True)

        def new_ctx(w=1100, h=900, scheme='light'):
            ctx = browser.new_context(viewport={'width': w, 'height': h}, color_scheme=scheme, accept_downloads=True)
            page = ctx.new_page()
            page.logs = []
            page.on('console', lambda m: page.logs.append((m.type, m.text)))
            page.on('pageerror', lambda e: page.logs.append(('pageerror', str(e))))
            return ctx, page

        def clean_console(page, name):
            bad = [l for l in page.logs if l[0] in ('error', 'pageerror') or 'Content Security Policy' in l[1] or 'Refused' in l[1]]
            check(name + ': no console errors or content-policy violations ' + str(bad[:2]), not bad)

        def no_junk(page, name):
            t = page.inner_text('body')
            check(name + ': no NaN / undefined / [object] on screen', not re.search(r'NaN|undefined|\[object|null%|Infinity', t))

        def no_overflow(page, name):
            w = page.evaluate('[document.documentElement.scrollWidth, window.innerWidth]')
            check(name + ': no sideways scrolling (' + str(w) + ')', w[0] <= w[1] + 1)

        # ---------------------------------------------------------------- sign-in
        section('Sign-in screen')
        ctx, page = new_ctx()
        page.goto(BASE + '/')
        page.wait_for_selector('#email')
        check('the sign-in form is shown first', page.is_visible('#key') and page.title().startswith('Sign in'))
        check('nothing from the app is shown before sign-in', not page.is_visible('#nav') and 'Rice' not in page.inner_text('body'))
        check('key field hides the key', page.get_attribute('#key', 'type') == 'password')
        page.click('button:has-text("Show")')
        check('the Show button reveals it', page.get_attribute('#key', 'type') == 'text')
        page.click('button:has-text("Hide")')
        page.screenshot(path=os.path.join(SHOTS, 'signin.png'))
        # wrong key: the screen still moves on (nothing to learn), but no mail goes out
        page.fill('#email', 'ann@example.org')
        page.fill('#key', 'PD-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA')
        page.click('button:has-text("Email me a code")')
        page.wait_for_selector('#code')
        time.sleep(0.3)
        mails = [json.loads(l) for l in open(MAIL)] if os.path.exists(MAIL) else []
        check('a wrong key looks the same on screen but sends no email', len(mails) == 0)
        page.fill('#code', '123456')
        page.click('button:has-text("Sign in")')
        page.wait_for_selector('.err')
        check('a wrong code shows a plain error', 'wrong or has expired' in page.inner_text('.err'))
        page.click('button:has-text("Start again")')
        page.wait_for_selector('#email')
        page.fill('#email', ''); page.click('button:has-text("Email me a code")')
        check('empty fields give a clear message', 'Enter your email' in page.inner_text('.err'))
        # keyboard
        page.goto(BASE + '/')
        page.wait_for_selector('#email')
        page.keyboard.press('Tab')
        focused = page.evaluate('document.activeElement && document.activeElement.tagName')
        check('keyboard: Tab moves into the form (' + str(focused) + ')', focused in ('INPUT', 'A', 'BUTTON'))
        page.logs = [l for l in page.logs if 'status of 401' not in l[1]]  # the wrong code above is meant to be refused
        clean_console(page, 'sign-in')
        ctx.close()

        # ---------------------------------------------------------------- Ann: list and detail
        section('Signed in: the list')
        ctx, ann = new_ctx()
        mails_ann = sign_in(ann, dirs[0])
        check('the director\'s name is shown', 'Ann Director' in ann.inner_text('#whoname'))
        check('navigation appears after sign-in', ann.is_visible('#nav'))
        check('both submissions need her vote', 'Needs my vote 2' in re.sub(r'\s+', ' ', ann.inner_text('.chips')))
        items = ann.locator('.item')
        check('two submissions listed', items.count() == 2)
        txt = ann.inner_text('.list')
        check('the hostile title is shown as plain text', '<img src=x' in txt and '<script>' in txt)
        check('and nothing ran', ann.evaluate('window.__xss === undefined'))
        check('no image tag or svg was created from the title', ann.locator('.list img, .list svg, .list script').count() == 0)
        check('tally line reads clearly', '0 of 3 directors have voted' in txt and '2 needed' in txt)
        no_junk(ann, 'list'); no_overflow(ann, 'list')
        ann.screenshot(path=os.path.join(SHOTS, 'list.png'), full_page=True)
        ann.click('button.chip:has-text("Decided")')
        ann.wait_for_selector('.empty')
        check('the Decided filter shows an empty message', 'Nothing here yet' in ann.inner_text('main'))
        ann.click('button.chip:has-text("Needs my vote")')

        section('A full review page (all nine analyses)')
        ann.click('.item:has-text("Health clinic")')
        ann.wait_for_selector('h1:has-text("Health clinic")')
        for title in ['Cost–benefit analysis', 'Life-cycle cost', 'Criteria weights', 'Option scores', 'Option ranking', 'Sensitivity', 'Risk simulation', 'Schedule risk', 'Priority ranking']:
            check('card: ' + title, ann.locator('section.card h2:has-text("' + title + '")').count() == 1)
        no_junk(ann, 'detail'); no_overflow(ann, 'detail')
        body = ann.inner_text('main')
        open(os.path.join(TMP, 'detail.txt'), 'w').write(body)
        check('shows the NPV in dollars', re.search(r'Net present value\s*\n\s*\$31,210', body, re.I) is not None)
        check('says the rate and horizon came from the engineer', 'both entered by the engineer' in body)
        check('shows the salvage warning', 'resale value of $2,000' in body)
        check('shows dates for the schedule', re.search(r'Planned finish\s*\n\s*(\d+ \w+|\w+ \d+,) 2028', body, re.I) is not None)
        check('shows chance of meeting the target date', re.search(r'Chance of meeting the target \(Jan 31, 2028\)\s*\n\s*\d+%', body, re.I) is not None)
        check('weather paragraph present', 'Weather and seasons add about' in body)
        check('engine provenance shown', 'pasel-engine 0.6.0' in body and 'Result fingerprint' in body)
        check('who sent it comes from the key', 'Field Engineer' in body and 'not by what the file says' in body)
        check('ranking shows County names', 'County A' in body and 'County B' in body)
        check('vote hidden notice', 'stays hidden until you vote' in body or 'stays hidden until you have voted' in body or ann.locator('#vote').count() == 1)
        check('sensitivity bars drawn', ann.locator('.bars .bar').count() >= 3)
        check('histograms drawn', ann.locator('.hist i').count() >= 10)
        # inputs
        check('the inputs card has the money lines', ann.locator('section[aria-label="What the engineer entered"] table').count() >= 3)
        check('raw JSON available but closed', ann.locator('details pre.json').count() >= 10 and not ann.locator('details[open] pre.json').count())
        clean_console(ann, 'detail')
        ann.screenshot(path=os.path.join(SHOTS, 'detail-top.png'))
        ann.screenshot(path=os.path.join(SHOTS, 'detail-full.png'), full_page=True)

        section('Re-running the engine to check')
        ann.click('button:has-text("Re-run the engine to check")')
        ann.wait_for_selector('.good')
        check('the re-check reports an identical result', 'exactly the same result' in ann.inner_text('.good'))

        section('Downloads')
        with ann.expect_download() as dl:
            ann.click('button:has-text("Download input")')
        d = json.load(open(dl.value.path()))
        check('input download is the submission', d['schema'] == 'pasel.submission/1' and d['meta']['county'] == 'Nimba')
        with ann.expect_download() as dl:
            ann.click('button:has-text("Download result")')
        d = json.load(open(dl.value.path()))
        check('result download is the engine result', d['schema'] == 'pasel.result/1' and 'cba' in d['results'])

        # ---------------------------------------------------------------- voting
        section('Voting')
        ann.click('button.no')
        check('Deny selects and the comment becomes required', 'Required' in ann.inner_text('#chint'))
        ann.click('button:has-text("Cast my vote")')
        check('deny without a reason is stopped on the page', 'Please say why' in ann.inner_text('#vote'))
        check('a confirmation dialog did not open for it', ann.locator('dialog[open]').count() == 0)
        ann.click('button.yes')
        ann.fill('#comment', 'Costs and benefits look reasonable <b>bold</b>')
        ann.click('button:has-text("Cast my vote")')
        ann.wait_for_selector('dialog[open]')
        check('a confirmation dialog explains it cannot be undone', 'cannot be changed' in ann.inner_text('dialog'))
        ann.click('dialog button:has-text("Go back")')
        check('going back does not vote', ann.locator('#vote button:has-text("Cast my vote")').count() == 1)
        ann.click('button:has-text("Cast my vote")')
        ann.wait_for_selector('dialog[open]')
        ann.click('dialog button:has-text("Yes, approve")')
        ann.wait_for_selector('.vote')
        check('after voting the page shows the votes and her comment as text', 'Costs and benefits look reasonable <b>bold</b>' in ann.inner_text('.vote') and ann.locator('.vote b').count() == 0)
        check('still open after one of three', 'Open. You have voted (approve)' in ann.inner_text('.banner'))
        check('the vote form is replaced by a note', 'A vote cannot be changed' in ann.inner_text('#vote') and ann.locator('#comment').count() == 0)
        ann.screenshot(path=os.path.join(SHOTS, 'voted.png'), full_page=True)
        ann.click('a:has-text("All submissions")')
        ann.wait_for_selector('h1:has-text("Submissions")')
        check('the list now counts it under Waiting for others', 'Waiting for others 1' in re.sub(r'\s+', ' ', ann.inner_text('.chips')))

        # Ben: blind view, then votes
        section('A second director')
        ctx2, ben = new_ctx(390, 800)
        sign_in(ben, dirs[1])
        ben.click('.item:has-text("Health clinic")')
        ben.wait_for_selector('h1:has-text("Health clinic")')
        t = ben.inner_text('main')
        check('Ben can see that one of three has voted but not who or how', '1 of 3 directors have voted' in t and 'Ann Director' not in ben.inner_text('.banner') and ben.locator('.vote').count() == 0 and 'stays hidden' in t.replace('\n', ' ') or 'hidden until you vote' in t)
        check('Ben\'s own page does not reveal Ann\'s comment', 'Costs and benefits look reasonable' not in t)
        no_overflow(ben, 'phone-width detail')
        no_junk(ben, 'phone-width detail')
        ben.screenshot(path=os.path.join(SHOTS, 'phone-detail.png'))
        ben.screenshot(path=os.path.join(SHOTS, 'phone-detail-full.png'), full_page=True)
        ben.click('button.yes')
        ben.click('button:has-text("Cast my vote")')
        ben.wait_for_selector('dialog[open]')
        ben.click('dialog button:has-text("Yes, approve")')
        ben.wait_for_selector('.banner.approved')
        check('the second approval decides it', 'Approved' in ben.inner_text('.banner') and 'locked' in ben.inner_text('.banner'))
        check('the vote panel is gone', ben.locator('#vote').count() == 0)
        check('both votes are now visible', ben.locator('.vote').count() == 2)
        ben.screenshot(path=os.path.join(SHOTS, 'phone-approved.png'), full_page=True)

        # Cy: sees it locked
        ctx3, cy = new_ctx()
        sign_in(cy, dirs[2])
        cy.click('button.chip:has-text("Decided")')
        cy.click('.item:has-text("Health clinic")')
        cy.wait_for_selector('.banner.approved')
        check('the third director sees a locked decision and no voting form', cy.locator('#vote').count() == 0 and 'locked' in cy.inner_text('.banner'))

        # deny flow on the hostile one by Cy and Ann
        cy.click('a:has-text("All submissions")')
        cy.click('button.chip:has-text("Needs my vote")')
        cy.click('.item')
        cy.wait_for_selector('#vote')
        check('hostile title still plain text on the detail page', '<script>' in cy.inner_text('h1') and cy.evaluate('window.__xss === undefined'))
        cy.click('button.no')
        cy.fill('#comment', 'The discount rate is missing a risk premium <script>window.__xss=4</script>')
        cy.click('button:has-text("Cast my vote")')
        cy.wait_for_selector('dialog[open]')
        cy.click('dialog button:has-text("Yes, deny")')
        cy.wait_for_selector('.vote')
        check('a script in a comment is shown as text, not run', cy.evaluate('window.__xss === undefined') and '<script>' in cy.inner_text('.vote'))
        ann.reload()
        ann.wait_for_selector('h1:has-text("Submissions")')
        ann.click('button.chip:has-text("Needs my vote")')
        ann.click('.item')
        ann.wait_for_selector('#vote')
        ann.click('button.no')
        ann.fill('#comment', 'Agreed, the discount rate needs a risk premium')
        ann.click('button:has-text("Cast my vote")')
        ann.wait_for_selector('dialog[open]')
        ann.click('dialog button:has-text("Yes, deny")')
        ann.wait_for_selector('.banner.denied')
        check('two denials make it denied', 'Denied' in ann.inner_text('.banner'))
        check('XSS never fired anywhere', all(p.evaluate('window.__xss === undefined') for p in (ann, ben, cy)))

        # ---------------------------------------------------------------- audit
        section('Audit page')
        ann.click('a#nav-audit')
        ann.wait_for_selector('h1:has-text("Audit log")')
        ann.wait_for_selector('.good, .err')
        check('integrity banner passes', 'Integrity check passed' in ann.inner_text('.good'))
        t = ann.inner_text('main')
        check('the log reads in plain language', 'voted approve' in t and 'decision reached: approved' in t and 'a submission arrived' in t and 'signed in' in t)
        check('the hostile title is plain text in the log', '<img src=x' in t)
        check('lines link to submissions', ann.locator('table a[href^="#/s/"]').count() >= 4)
        no_junk(ann, 'audit'); no_overflow(ann, 'audit')
        ann.screenshot(path=os.path.join(SHOTS, 'audit.png'), full_page=True)
        clean_console(ann, 'audit')

        # ---------------------------------------------------------------- accessibility basics
        section('Accessibility basics')
        small = ann.evaluate('''() => [...document.querySelectorAll('button, a.btn, .chip')].filter(e => e.offsetParent !== null).map(e => e.getBoundingClientRect().height).filter(h => h < 34).length''')
        check('every visible button is at least 34px tall (' + str(small) + ' smaller)', small == 0)
        ann.goto(BASE + '/#/')
        ann.wait_for_selector('h1:has-text("Submissions")')
        ann.keyboard.press('Tab'); ann.keyboard.press('Tab')
        outline = ann.evaluate('(() => { const s = getComputedStyle(document.activeElement); return [s.outlineStyle, parseFloat(s.outlineWidth)]; })()')
        check('keyboard focus is visibly outlined ' + str(outline), outline[0] != 'none' and outline[1] >= 2)

        def lum(rgb):
            c = [v / 255 for v in rgb]
            c = [v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4 for v in c]
            return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

        def contrast(a, b):
            la, lb = lum(a), lum(b)
            return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)

        def colours(page, selector):
            return page.evaluate('''(sel) => { const el = document.querySelector(sel); if (!el) return null;
              const parse = (s) => (s.match(/[\\d.]+/g) || []).map(Number);
              let bg = null, n = el; while (n && !bg) { const c = parse(getComputedStyle(n).backgroundColor); if (c.length >= 3 && (c.length === 3 || c[3] > 0.5)) bg = c.slice(0, 3); n = n.parentElement; }
              return [parse(getComputedStyle(el).color).slice(0, 3), bg || [255, 255, 255]]; }''', selector)

        for scheme in ('light', 'dark'):
            cx, pg = new_ctx(1100, 900, scheme)
            pg.goto(BASE + '/'); pg.wait_for_selector('#email')
            n = len([json.loads(l) for l in open(MAIL) if json.loads(l)['to'] == 'cy@example.org'])
            sign_in(pg, dirs[2], n)
            pg.click('button.chip:has-text("All")')
            pairs = {'body text': 'main h1', 'muted': '.item .m', 'badge pending/approved': '.badge.approved', 'badge denied': '.badge.denied', 'chip selected': '.chip[aria-pressed="true"]', 'header': 'header.top .brand', 'tally': '.item .f .sm'}
            for name, sel in pairs.items():
                c = colours(pg, sel)
                if c is None:
                    continue
                r = contrast(c[0], c[1])
                check(f'{scheme} mode contrast, {name}: {r:.1f}:1', r >= 4.5)
            pg.click('.item:has-text("Health clinic")')
            pg.wait_for_selector('.banner.approved')
            for name, sel in {'banner approved': '.banner.approved', 'tile value': '.tile .v', 'tile label': '.tile .k', 'warning': '.warn', 'table header': 'th', 'link': '.crumb', 'good box': '.good, .note'}.items():
                c = colours(pg, sel)
                if c is None:
                    continue
                r = contrast(c[0], c[1])
                check(f'{scheme} mode contrast, {name}: {r:.1f}:1', r >= 4.5)
            pg.screenshot(path=os.path.join(SHOTS, f'detail-{scheme}.png'))
            cx.close()

        # ---------------------------------------------------------------- sessions in the browser
        section('Sessions')
        ctx4, p4 = new_ctx()
        n = len([json.loads(l) for l in open(MAIL) if json.loads(l)['to'] == 'ann@example.org'])
        sign_in(p4, dirs[0], n)
        cookies = ctx4.cookies()
        sc = [c for c in cookies if c['name'] == 'pasel']
        check('the session cookie is HttpOnly and SameSite=Strict', len(sc) == 1 and sc[0]['httpOnly'] and sc[0]['sameSite'] == 'Strict')
        check('script on the page cannot read the cookie', p4.evaluate('document.cookie') == '')
        p4.click('button.chip:has-text("All")')
        p4.click('.item >> nth=0')
        p4.wait_for_selector('.banner')
        ctx4.clear_cookies()
        p4.click('a:has-text("All submissions")')
        p4.wait_for_selector('#email')
        check('if the session disappears the page returns to sign-in with a message', 'session ended' in p4.inner_text('main'))
        ctx4.close()
        n = len([json.loads(l) for l in open(MAIL) if json.loads(l)['to'] == 'ann@example.org'])
        ctx5, p5 = new_ctx()
        sign_in(p5, dirs[0], n)
        p5.click('button:has-text("Sign out")')
        p5.wait_for_selector('#email')
        check('sign out returns to sign-in', 'signed out' in p5.inner_text('main'))
        p5.go_back()
        p5.reload()
        p5.wait_for_selector('#email')
        check('after sign out, reloading shows the sign-in again, not the list', 'Needs my vote' not in p5.inner_text('body'))
        ctx5.close()

        # ---------------------------------------------------------------- admin page
        section('Admin page')
        ctxa, pa = new_ctx()
        calls = []
        pa.on('response', lambda r: calls.append((r.status, r.request.method, r.url.replace(BASE, ''), (r.request.post_data or '')[:120])) if '/api/admin' in r.url else None)
        pa.goto(BASE + '/admin')
        pa.wait_for_selector('#tok')
        pa.fill('#tok', 'wrong-token-wrong-token-1234')
        pa.click('button:has-text("Unlock")')
        pa.wait_for_selector('.err')
        check('a wrong token is refused', 'Wrong admin token' in pa.inner_text('.err'))
        pa.fill('#tok', ADMIN)
        pa.click('button:has-text("Unlock")')
        pa.wait_for_selector('h1:has-text("Administration")')
        pa.wait_for_selector('table')
        t = pa.inner_text('main')
        check('lists the three directors and the engineer', 'Ann Director' in t and 'Cy Director' in t and 'Field Engineer' in t)
        check('integrity passes', 'Integrity check passed' in t)
        check('warns that mail is in test mode', 'NOT being emailed' in t)
        check('the page never shows an existing key', 'PD-' not in t and 'PE-' not in t)
        check('the token is not kept in the page storage', pa.evaluate('JSON.stringify([localStorage.length, sessionStorage.length, document.cookie])') == '[0,0,""]')
        pa.fill('#dn', 'Dee Director'); pa.fill('#de', 'dee@example.org')
        pa.click('button:has-text("Add director")')
        pa.wait_for_selector('.keybox')
        k = pa.inner_text('.keybox')
        check('the new director\'s key is shown once, in a box', re.match(r'^PD-[0-9A-Z]{5}(-[0-9A-Z]{5}){4}$', k) is not None)
        check('and the table now lists them', 'Dee Director' in pa.inner_text('table'))
        pa.fill('#en', 'Second Engineer'); pa.fill('#eno', 'phone 2')
        pa.click('button:has-text("Issue phone key")')
        pa.wait_for_selector('.keybox:has-text("PE-")')
        check('a phone key is shown once', re.match(r'^PE-[0-9A-Z]{5}(-[0-9A-Z]{5}){5}$', pa.inner_text('.keybox')) is not None)
        pa.fill('#dn', 'Dee Two'); pa.fill('#de', 'dee@example.org')
        pa.click('button:has-text("Add director")')
        pa.wait_for_selector('.err')
        check('a duplicate director shows an error message', 'already on the board' in pa.inner_text('.err'))
        if failed:
            print('  admin calls:', calls)
        pa.screenshot(path=os.path.join(SHOTS, 'admin.png'), full_page=True)
        pa.locator('tr:has-text("Dee Director") button:has-text("Remove")').click()
        pa.wait_for_selector('dialog[open]')
        check('removing asks first and explains', 'cannot be undone' in pa.inner_text('dialog'))
        pa.click('dialog button:has-text("Remove from the board")')
        pa.wait_for_selector('tr:has-text("Dee Director"):has-text("removed")')
        check('removed director is marked removed', True)
        with pa.expect_download() as dl:
            pa.click('button:has-text("Download a backup")')
        b = json.load(open(dl.value.path()))
        check('backup holds the submissions and the audit log and no keys', len(b['submissions']) == 2 and len(b['audit']) > 10 and 'key_hash' not in json.dumps(b))
        no_overflow(pa, 'admin')
        pa.logs = [l for l in pa.logs if not re.search(r'status of (401|409)', l[1])]  # wrong token and duplicate were meant to be refused
        clean_console(pa, 'admin')
        pa.click('button:has-text("Lock")')
        pa.wait_for_selector('#tok')
        check('Lock forgets the token', pa.input_value('#tok') == '')
        ctxa.close()

        browser.close()

    section('Server output')
    time.sleep(0.2)
except BaseException as exc:  # a crash must never look like a pass
    import traceback
    traceback.print_exc()
    failed += 1
    fails.append('the test run crashed: ' + repr(exc)[:200])
finally:
    if server:
        server.terminate()
        try:
            out = server.communicate(timeout=5)[0]
        except Exception:
            server.kill(); out = ''
        leaked = [k for k in [ADMIN, ENV['PASEL_SECRET']] if k in out]
        check('the server log never contains the admin token or the secret', not leaked)
        keys_in_log = re.findall(r'P[DE]-[0-9A-Z]{5}-', out)
        check('nor any access key', not keys_in_log)
        errs = [l for l in out.splitlines() if '"ev":"error"' in l]
        check('and no server errors were logged (' + str(len(errs)) + ')', not errs)
    print('\nBrowser tests: %d passed, %d failed (screenshots in %s)' % (passed, failed, SHOTS))
    if fails:
        print('Failed:\n - ' + '\n - '.join(fails))
    shutil.copytree(SHOTS, '/tmp/pasel-shots', dirs_exist_ok=True)
    shutil.copy(os.path.join(TMP, 'detail.txt'), '/tmp/pasel-detail.txt') if os.path.exists(os.path.join(TMP, 'detail.txt')) else None
    sys.exit(1 if failed else 0)
