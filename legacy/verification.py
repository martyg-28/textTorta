"""Screen existing first-party opt-ins, never discover recipients. Federal DNC only."""
import os, re, json, base64
from pathlib import Path
from datetime import datetime, timezone, timedelta
from urllib.request import Request, urlopen
from urllib.parse import quote

def line_type(phone):
    sid=os.environ.get('TWILIO_ACCOUNT_SID',''); token=os.environ.get('TWILIO_AUTH_TOKEN','')
    if not sid or not token: return 'unknown'
    auth=base64.b64encode(f'{sid}:{token}'.encode()).decode()
    req=Request('https://lookups.twilio.com/v2/PhoneNumbers/'+quote(phone,safe='')+'?Fields=line_type_intelligence',headers={'Authorization':'Basic '+auth})
    try:
        with urlopen(req,timeout=12) as r: data=json.loads(r.read(100_000))
        x=data.get('line_type_intelligence') or {}
        return x.get('type','unknown') if data.get('valid') and x.get('error_code') is None else 'unknown'
    except Exception: return 'unknown'

def dnc_status(phone):
    if not re.fullmatch(r'\+1[2-9][0-9]{9}',phone): return 'unknown'
    directory=os.environ.get('DNC_DIRECTORY','')
    if not directory: return 'unknown'
    # Agency-specific authorized FULL area-code snapshots, not delta files.
    root=Path(directory); area=phone[2:5]; target=phone[2:]
    try:
        meta=json.loads((root/(area+'.json')).read_text())
        downloaded=datetime.fromisoformat(meta['downloaded_at']); age=datetime.now(timezone.utc)-downloaded
        if not meta.get('full_snapshot') or meta.get('area_code')!=area or age<timedelta(0) or age>timedelta(days=31): return 'unknown'
        count=0; hit=False
        with (root/(area+'.txt')).open() as f:
            for raw in f:
                n=raw.strip()
                if not n: continue
                if not re.fullmatch(r'[0-9]{10}',n) or not n.startswith(area): return 'unknown'
                count+=1; hit=hit or n==target
        if count!=meta.get('record_count') or count==0: return 'unknown'
        return 'listed' if hit else 'not_listed'
    except (OSError,ValueError,KeyError,TypeError): return 'unknown'
