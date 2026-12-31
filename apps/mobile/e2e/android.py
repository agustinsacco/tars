#!/usr/bin/env python3
"""Update a paired phone on an emulator and check that nothing is lost.

android.py <new.apk> <output folder> [--from <old.apk>]

Both APKs must have the same signature. The emulator must trust the test authority, and
tests/companion/phone-host.ts must run with its default port. With --from, the old build is
installed and paired first, then updated in place. Without it, the new build is paired.
"""
import json
import re
import subprocess
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

APP = 'com.saccolabs.tars'
CONTROL = 'http://127.0.0.1:8444'
COMPOSER = 'Message T(?:ars|ARS)'  # The name comes from the settings.
OUT = Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)
steps = []
skipped = []


def adb(*args, check=True, binary=False):
    result = subprocess.run(['adb', *args], capture_output=True, timeout=180)
    if check and result.returncode:
        raise RuntimeError(f'adb {args[0]} failed: {result.stderr.decode()[-400:]}')
    return result.stdout if binary else result.stdout.decode(errors='replace')


def shell(command, check=True):
    return adb('shell', command, check=check)


def host(path):
    with urllib.request.urlopen(CONTROL + path, timeout=20) as answer:
        data = json.load(answer)
    if 'error' in data:
        raise RuntimeError(data['error'])
    return data


def nodes():
    shell('rm -f /sdcard/ui.xml', check=False)
    shell('uiautomator dump /sdcard/ui.xml', check=False)
    raw = shell('cat /sdcard/ui.xml', check=False)
    start = raw.find('<?xml')
    if start < 0:
        return []
    try:
        return list(ET.fromstring(raw[start:]).iter('node'))
    except ET.ParseError:
        return []


def words(node):
    return [node.get(key) or '' for key in ('text', 'content-desc', 'hint')]


def find(pattern, field=False):
    """The first match on screen. A field often shares its name with the label above it."""
    for node in nodes():
        if field and node.get('class') != 'android.widget.EditText':
            continue
        if any(re.search(pattern, value) for value in words(node)):
            return node
    return None


def until(what, check, seconds=60):
    end = time.time() + seconds
    while time.time() < end:
        value = check()
        # A screen element without children is false in Python.
        if value is not None and value is not False:
            return value
        time.sleep(1)
    seen = [value for node in nodes() for value in words(node) if value]
    raise AssertionError(f'{what}. On screen: {seen[:60]}')


def see(pattern, seconds=60):
    return until(f'Expected to see {pattern!r}', lambda: find(pattern), seconds)


def tap(node):
    left, top, right, bottom = map(int, re.findall(r'\d+', node.get('bounds')))
    shell(f'input tap {(left + right) // 2} {(top + bottom) // 2}')
    time.sleep(1)


def press(pattern, seconds=60):
    tap(see(pattern, seconds))


def reach(pattern, tries=6, field=False):
    """Scroll a native screen down until the control shows."""
    for _ in range(tries):
        node = find(pattern, field)
        if node is not None:
            return node
        shell('input swipe 500 1500 500 800 300')
        time.sleep(1)
    return see(pattern, 5)


def fill(pattern, value):
    tap(reach(pattern, field=True))
    shell('input keyevent KEYCODE_MOVE_END')
    shell("input text '" + value.replace(' ', '%s') + "'")
    time.sleep(1)


def hide_keyboard():
    if 'mInputShown=true' in shell('dumpsys input_method', check=False):
        shell('input keyevent KEYCODE_BACK')
        time.sleep(1)


def launch():
    # Exactly what the app icon does.
    shell(f'am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER '
          f'-f 0x10200000 -n {APP}/.MainActivity')


def picture(name):
    # The emulator's own console draws protected screens too. A phone would show black.
    # It takes a folder and picks the file name.
    before = set(OUT.glob('Screenshot_*.png'))
    adb('emu', 'screenrecord', 'screenshot', str(OUT), check=False)
    time.sleep(1)
    for path in set(OUT.glob('Screenshot_*.png')) - before:
        path.replace(OUT / f'{name}.png')


def step(name):
    steps.append(name)
    print(f'ok   {name}', flush=True)


def version():
    return int(re.search(r'versionCode=(\d+)', shell(f'dumpsys package {APP}')).group(1))


def top():
    match = re.search(r'topResumedActivity=.*?/(\S+)', shell('dumpsys activity activities'))
    return match.group(1) if match else ''


def flags():
    """The flags of the focused window, which must be ours."""
    window = re.search(r'mCurrentFocus=.*?(\S+)/', shell('dumpsys window'))
    if not window or not window.group(1).endswith(APP):
        raise AssertionError('TARS is not in front')
    block = re.search(r'Window #\d+ Window\{[^}]*' + re.escape(top()) + r'\}.*?(?=\n  Window #|\Z)',
                      shell('dumpsys window windows'), re.S)
    if not block:
        raise AssertionError('Cannot read the window flags')
    return re.search(r'\bfl=([^\n]*)', block.group(0)).group(1)


def secure():
    """Whether Android refuses to capture the focused window."""
    return 'SECURE' in flags()


def pair():
    launch()
    see('^Pair this phone$', 120)
    assert secure(), 'The pairing screen can be captured'
    picture(f'1-pair-build-{version()}')
    invite = host('/invite')
    fill('^Private HTTPS host$', invite['url'])
    fill('^One-time code$', invite['code'])
    picture(f'2-keyboard-build-{version()}')
    hide_keyboard()
    tap(reach('^Check host$'))
    see(re.escape(invite['fingerprint']))
    picture(f'3-fingerprint-build-{version()}')
    press('Matches')
    see('Approve on your host')
    assert host('/approve')['approved'] == 1
    see(COMPOSER, 90)
    step(f'build {version()} pairs by typing the invite')


def reminders_on():
    shell('input keyevent KEYCODE_BACK')
    see('Your host')
    tap(reach('^Enable on this phone$'))

    def started():
        allow = find('^Allow$')
        if allow is not None:
            tap(allow)
        return find('^On for this phone')

    until('Reminders did not start', started)
    step('turned phone reminders on')


def checking():
    """Whether the periodic reminder check (job 845) is scheduled now, not only in the history."""
    return re.search(r'JOB .*#u\d+a\d+/845\b.* ' + re.escape(APP) + r'/\S*ReminderJobService',
                     shell('dumpsys jobscheduler'))


def voice():
    press('^Start voice conversation$')
    allow = until('No microphone question', lambda: find('While using the app'), 20)
    tap(allow)
    until('The host got no sound', lambda: host('/state')['frames'] > 9, 40)
    assert 'KEEP_SCREEN_ON' in flags(), 'The screen can turn off'
    step('live voice sends sound and keeps the screen on')
    see('Synthetic voice check|new emails|The host heard: Can you')
    picture('6-voice')
    shell('input keyevent KEYCODE_HOME')
    until('Voice kept listening in the background', lambda: host('/state')['listening'] == 0, 20)
    step('live voice shows the words and stops in the background')

    launch()
    see('Session interrupted', 90)
    press('^Back to chat$')
    see(COMPOSER)
    step('returning after voice keeps the conversation')


def no_crashes():
    crashes = shell(f'logcat -d -b crash | grep -c "{APP}"', check=False).strip()
    assert crashes == '0', shell('logcat -d -b crash | tail -60')
    step('no crashes')


def main():
    new = sys.argv[1]
    old = sys.argv[sys.argv.index('--from') + 1] if '--from' in sys.argv else None
    adb('uninstall', APP, check=False)
    adb('install', old or new)
    before = version()
    pair()
    reminders_on()
    assert checking(), 'No reminder check is scheduled'
    if old:
        press('^Open Tars$')
        see(COMPOSER, 90)
        fill(COMPOSER, 'pack the map')
        until('The draft is not on screen', lambda: find('pack the map'))
        shell('input keyevent KEYCODE_HOME')
        time.sleep(3)
        adb('install', '-r', new)
        assert version() > before, 'The build number did not go up'
        assert checking(), 'The update lost the reminder checks'
        launch()
        # No pairing, no fingerprint: straight into the conversation, with the draft.
        see('pack the map', 120)
        assert host('/state')['devices'] == ['Android'], 'The update paired again'
        step(f'updated build {before} to {version()}: pairing, draft and reminder checks kept')
        press('^Send message$')
    else:
        press('^Open Tars$')
        fill(COMPOSER, 'pack the map')
        press('^Send message$')
    see('The host heard: pack the map')
    assert host('/state')['heard'] == ['pack the map']
    hide_keyboard()
    assert not secure(), 'The open conversation blocks screenshots'
    picture('4-conversation')
    step('sent a message and got the reply')

    # The app icon must bring the open conversation back, not close it.
    documents = host('/state')['documents']
    shell('input keyevent KEYCODE_HOME')
    time.sleep(3)
    launch()
    see('The host heard: pack the map')
    assert top().endswith('CompanionActivity'), top()
    assert host('/state')['documents'] == documents, 'Coming back loaded the page again'
    step('the app icon returns to the open conversation')

    shell('input keyevent KEYCODE_BACK')
    see('Your host')
    see('^On for this phone')
    assert secure(), 'The connection screen can be captured'
    picture('5-host')
    step('Back shows the saved host with reminders still on')

    # Another app sends an address. It must not open anything but the launcher.
    shell(f"am start -a android.intent.action.VIEW -d 'x://y/_sitemap' -n {APP}/.MainActivity")
    time.sleep(3)
    see('Your host')
    assert find('Unmatched|Sitemap') is None, 'Another app chose the screen'
    shell(f'am force-stop {APP}')
    shell(f"am start -a android.intent.action.VIEW -d 'x://y/anything' -n {APP}/.MainActivity")
    until('An outside address did not open Tars', lambda: find('Your host|' + COMPOSER), 90)
    step('an address from another app opens the normal screen')

    shell(f'am force-stop {APP}')
    host('/renew')
    launch()
    see(COMPOSER, 90)
    state = host('/state')
    assert state['proofs'] >= 1 and state['devices'] == ['Android'], state
    step('a renewed certificate keeps the pairing')

    host('/revoke')
    see('The host declined this phone', 120)
    see('Forget this phone')
    step('a revoked phone keeps its saved pairing and says why')

    tap(reach('^Forget this phone$'))
    press('(?i)^Forget$')
    pair()

    no_crashes()

    # Last, because the emulator's own sound device can crash the whole emulator here.
    try:
        voice()
    except Exception:
        if adb('get-state', check=False).strip() == 'device':
            raise
        skipped.append('the rest of live voice: the emulator crashed, not Tars. Check it on a phone.')
        print(f'SKIP {skipped[-1]}', flush=True)
    else:
        no_crashes()


try:
    main()
except BaseException:
    picture('failure')
    raise
finally:
    (OUT / 'steps.json').write_text(json.dumps({'checked': steps, 'not checked': skipped}, indent=2))
print(f'{len(steps)} checks passed, {len(skipped)} not checked')
