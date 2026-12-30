"""Dory Chat local app launcher. Starts a loopback-only service on demand."""
from pathlib import Path
import os, subprocess, time, http.client, ctypes
HERE = Path(__file__).resolve().parent
HOST = '127.0.0.1'
PORT = 18473
URL = 'http://127.0.0.1:18473/'
NODE = Path(os.environ['ProgramFiles']) / 'nodejs' / 'node.exe'
EDGE = Path(os.environ['ProgramFiles(x86)']) / 'Microsoft' / 'Edge' / 'Application' / 'msedge.exe'

def ready():
    c = http.client.HTTPConnection(HOST, PORT, timeout=1)
    try:
        c.request('GET', '/ready')
        r = c.getresponse()
        return r.status == 200 and r.read(40) == b'dory-chat-2'
    except (OSError, http.client.HTTPException):
        return False
    finally:
        c.close()

def run():
    if not ready():
        with (HERE / 'startup.log').open('ab') as log:
            p = subprocess.Popen([str(NODE), str(HERE/'server.cjs')], cwd=HERE,
                stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                creationflags=subprocess.CREATE_NO_WINDOW)
        for _ in range(100):
            time.sleep(0.12)
            if ready(): break
            if p.poll() is not None and ready(): break
        else: raise RuntimeError('Could not start Dory Chat. Another program may be using port 18473.')
    browser = EDGE if EDGE.exists() else Path(os.environ['ProgramFiles'])/'Google/Chrome/Application/chrome.exe'
    subprocess.Popen([str(browser),'--app='+URL,'--window-size=1220,830'],cwd=HERE,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    (HERE/'last-open.txt').write_text(time.strftime('%Y-%m-%d %H:%M:%S')+' '+URL,encoding='utf8')

if __name__ == '__main__':
    try:
        run()
    except Exception as exc:
        (HERE/'startup-error.txt').write_text(str(exc),encoding='utf8')
        ctypes.windll.user32.MessageBoxW(None,str(exc),'Dory Chat',16)
        raise SystemExit(1)

